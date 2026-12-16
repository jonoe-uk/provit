import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_MODE } from '../env.js';
import { digest, preview } from './canonical.mjs';
import { BenchError } from './errors.js';
import { instrumentNames, instrumentPlugin, rendersFromCoverage, renderTimeFromProfile, type InstrumentNames } from './react-instrument.js';
import type { Interaction, ReactSpec } from './spec.js';

// esbuild and playwright-core are imported only when a React spec runs, so a Node-only install never
// loads them (they are external to the CLI and MCP bundles).

const HOOK = fileURLToPath(new URL('./react-hook.js', import.meta.url));
const HARNESS = fileURLToPath(new URL('./react-harness.js', import.meta.url));

export interface ComponentStat {
  renders: number;
  /** Own render time, children excluded, summed over the measured commits. */
  selfMs: number;
}

export interface ReactRun {
  value: number;
  digests: string[];
  previews: string[];
  browser: string;
  components: Record<string, ComponentStat>;
  /** Packages in the bundle that can render components where the metrics do not look, e.g. react-dom/server. */
  otherRenderers: string[];
  /** Repository files that went into the bundle (not node_modules), relative to the checkout. */
  sourceFiles: string[];
}

interface Bundle {
  code: string;
  otherRenderers: string[];
  sourceFiles: string[];
  names: InstrumentNames;
}

async function bundle(root: string, spec: ReactSpec): Promise<Bundle> {
  const { build } = await import('esbuild');
  const component = path.resolve(root, spec.component.module);
  // The profiling build is a production build with the Profiler (and the DevTools hook) switched on:
  // dev builds are not production builds, but a plain production build reports no timings.
  const entry = `
    import ${JSON.stringify(HOOK)};
    import { createElement, Profiler, version } from 'react';
    import { createRoot } from 'react-dom/client';
    import * as target from ${JSON.stringify(component)};
    import { install } from ${JSON.stringify(HARNESS)};
    install({ createElement, Profiler, createRoot, target, version, exportName: ${JSON.stringify(spec.component.export)} });
  `;
  const nonce = randomBytes(8).toString('hex');
  const renderers: string[] = [];
  let result;
  try {
    result = await build({
      stdin: { contents: entry, resolveDir: root, loader: 'js', sourcefile: 'provit-entry.js' },
      absWorkingDir: root,
      bundle: true,
      write: false,
      metafile: true,
      format: 'iife',
      platform: 'browser',
      target: 'chrome120',
      define: { 'process.env.NODE_ENV': JSON.stringify(BUILD_MODE) },
      alias: { 'react-dom/client': 'react-dom/profiling' },
      loader: { '.js': 'jsx' },
      jsx: 'automatic',
      minify: false, // component names are the scan's evidence
      legalComments: 'none',
      logLevel: 'silent',
      plugins: [instrumentPlugin(nonce, renderers, spec.metric !== 'interaction-latency')],
    });
  } catch (err) {
    const e = err as { errors?: { text: string; location?: { file: string; line: number } }[]; message: string };
    const detail = e.errors?.map((m) => `${m.location ? `${m.location.file}:${m.location.line} ` : ''}${m.text}`).join('\n') ?? e.message;
    throw new BenchError(`could not bundle ${spec.component.module} for the browser:\n${detail}`);
  }
  const inputs = Object.keys(result.metafile.inputs);
  // A second renderer would do its work where the counts and the profile do not look.
  const others = inputs.filter(
    (f) =>
      /(^|\/)react-dom(-client\.[\w.]+|(-profiling)?\.development|\/umd\/[\w.-]+)\.js$/.test(f) ||
      // React 18's main file: fine in its own package, where it is pointed at the profiling renderer, and a second renderer anywhere else.
      (/(^|\/)react-dom\.production\.min\.js$/.test(f) && !/(^|\/)react-dom\/cjs\/[^/]+$/.test(f)),
  );
  if (renderers.length === 0) {
    throw new BenchError('cannot measure renders with this version of react-dom: its profiling build was not found. PROVIT needs React 18 or newer');
  }
  if (renderers.length !== 1 || others.length > 0) {
    throw new BenchError(`expected exactly one copy of the React renderer in the bundle, found ${[...renderers, ...others].join(', ')}`);
  }
  const otherRenderers = [...new Set(inputs.map((f) => OTHER_RENDERERS.exec(f)?.[1]).filter((name) => name !== undefined))]
    .map((name) => (name === 'react-dom' ? 'react-dom/server' : name));
  const sourceFiles = inputs
    .filter((f) => !f.startsWith('<') && !f.split('/').includes('node_modules'))
    .map((f) => path.relative(root, path.resolve(root, f)))
    .filter((f) => !f.startsWith('..'));
  return { code: result.outputFiles[0]!.text, sourceFiles, names: instrumentNames(nonce), otherRenderers };
}

/** PROVIT_BROWSER (a path to Chrome or Chromium) overrides the installed Google Chrome. No browser is downloaded. */
function launchOptions() {
  const executablePath = process.env.PROVIT_BROWSER;
  return {
    headless: true,
    ...(executablePath ? { executablePath } : { channel: 'chrome' as const }),
    args: [
      '--disable-extensions',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--force-device-scale-factor=1',
      '--mute-audio',
    ],
  };
}

async function launch() {
  const { chromium } = await import('playwright-core');
  try {
    return await chromium.launch(launchOptions());
  } catch (err) {
    throw new BenchError(
      `could not start Chrome: ${(err as Error).message.split('\n')[0]}\n` +
        'PROVIT measures React in the Google Chrome installed on this machine (no browser is downloaded). ' +
        'Install Chrome, or set PROVIT_BROWSER to the path of a Chrome or Chromium executable.',
    );
  }
}

/** The browser version, for the environment record: results from different browsers are not comparable. */
export async function browserVersion(): Promise<string> {
  const browser = await launch();
  try {
    return browser.version();
  } finally {
    await browser.close();
  }
}

/** Other ways to run components: React's server renderer, its other renderers, and lookalikes. */
const OTHER_RENDERERS = /(?:^|\/)node_modules\/(react-dom(?=\/(?:cjs\/react-dom-server|server|static))|react-reconciler|react-test-renderer|react-art|preact|preact-render-to-string|inferno)\//;

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof launch>>['newPage']>>;
type Cdp = Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>>;

/** Often enough to resolve a few milliseconds of rendering. */
const SAMPLING_US = 100;

/** Reads the spec's metric from V8. `start` begins the measured part, `stop` ends it and returns the value. */
async function v8Meter(cdp: Cdp, metric: ReactSpec['metric'], names: InstrumentNames) {
  if (metric === 'interaction-latency') return undefined;
  await cdp.send('Profiler.enable');
  if (metric === 'render-count') {
    // Started before the bundle runs: V8 counts exactly only from then on. Each reading resets the counts.
    await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
    return {
      start: async () => void (await cdp.send('Profiler.takePreciseCoverage')),
      stop: async () => rendersFromCoverage(await cdp.send('Profiler.takePreciseCoverage'), names),
    };
  }
  await cdp.send('Profiler.setSamplingInterval', { interval: SAMPLING_US });
  return {
    start: async () => void (await cdp.send('Profiler.start')),
    stop: async () => renderTimeFromProfile((await cdp.send('Profiler.stop')).profile, names),
  };
}

/**
 * Resolves once two frames pass with no commit and no DOM change, so effects that set state are
 * included. Runs in an isolated world: it shares the DOM with the page but has its own globals, so a
 * page that replaces requestAnimationFrame cannot make it finish early. React's commits arrive as a
 * DOM event from the hook; DOM changes are watched directly in case that event is suppressed.
 */
const SETTLE = `(() => {
  let seq = 0;
  addEventListener('provit-commit', () => { seq++; }, true);
  new MutationObserver(() => { seq++; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  globalThis.settle = async () => {
    for (let i = 0; i < 50; i++) {
      const before = seq;
      await frame();
      await frame();
      if (before === seq) return;
    }
  };
})()`;

async function settler(cdp: Cdp): Promise<() => Promise<void>> {
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId: contextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'provit' });
  const evaluate = async (expression: string) => {
    const { exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, contextId, awaitPromise: true });
    if (exceptionDetails) throw new BenchError(`could not tell when the page settled: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  };
  await evaluate(SETTLE);
  return () => evaluate('settle()');
}

async function perform(page: Page, step: Interaction): Promise<void> {
  const target = page.locator(step.selector).first();
  if (step.type === 'type') await target.pressSequentially(step.text);
  else if (step.type === 'click') await target.click();
  else await target.press(step.key);
}

/**
 * One run: a fresh Chrome process and profile, the component bundled from this checkout, the page
 * offline. No metric is taken from JavaScript the component could patch: latency is this process's
 * clock around each interaction, render count is V8's count of calls to a marker in React, render
 * time is V8's CPU samples of React's render phase, and the equivalence digests are of the DOM as
 * Chrome reports it. Whether the page has settled is decided in an isolated world, whose globals the
 * page cannot reach. Only the per-component breakdown that scan ranks comes from the page itself.
 */
export async function runReactOnce(root: string, spec: ReactSpec): Promise<ReactRun> {
  const code = await bundle(root, spec);
  const browser = await launch();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BenchError(`benchmark run timed out after ${spec.timeoutMs} ms`)), spec.timeoutMs);
  });
  try {
    return await Promise.race([drive(browser, spec, code), deadline]);
  } finally {
    clearTimeout(timer);
    await browser.close().catch(() => undefined);
  }
}

async function drive(browser: Awaited<ReturnType<typeof launch>>, spec: ReactSpec, code: Bundle): Promise<ReactRun> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
  });
  // Offline: no network noise, and nothing in the page can reach out.
  await context.route('**/*', (route) => route.abort());
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  const snapshot = async () => {
    const html = await page.locator('#root').innerHTML();
    return { digest: digest(html), preview: preview(html) };
  };

  // A component that throws after mounting is caught by React, which unmounts the tree: no pageerror,
  // just an empty DOM. Read what React reported after every step so that cannot pass as a result.
  const assertNoThrow = async () => {
    const thrown = (await page.evaluate(() => (globalThis as any).__provit.errors())) as string[];
    if (thrown.length > 0) throw new BenchError(`the component threw: ${thrown[0]}`);
  };

  const outputs: { digest: string; preview: string }[] = [];
  let latency = 0;
  let value: number;
  try {
    await page.setContent('<!doctype html><meta charset="utf-8"><div id="root"></div>');
    const cdp = await context.newCDPSession(page);
    await cdp.send('Runtime.enable');
    const settle = await settler(cdp); // before the component loads, so its listeners come first
    const meter = await v8Meter(cdp, spec.metric, code.names);
    // A script tag, as a real app loads: code compiled over the DevTools protocol is optimised differently.
    await page.addScriptTag({ content: code.code });
    const startMeasuring = async () => {
      await page.evaluate(() => (globalThis as any).__provit.reset());
      await meter?.start();
    };

    if (spec.includeMount) await startMeasuring();
    await page.evaluate((props) => (globalThis as any).__provit.mount(props), spec.props as Record<string, unknown>);
    await settle();
    await assertNoThrow();
    outputs.push(await snapshot()); // the DOM as mounted, before any warm-up changes it

    for (const step of spec.warmup) {
      await perform(page, step);
      await settle();
      await assertNoThrow();
    }
    if (!spec.includeMount) await startMeasuring();

    for (const step of spec.interactions) {
      const start = process.hrtime.bigint();
      await perform(page, step);
      await settle();
      latency += Number(process.hrtime.bigint() - start) / 1e6;
      await assertNoThrow();
      outputs.push(await snapshot());
    }
    value = meter ? await meter.stop() : latency;
  } catch (err) {
    if (pageErrors.length > 0) throw new BenchError(`the page threw: ${pageErrors[0]}`);
    throw err instanceof BenchError ? err : new BenchError(`React run failed: ${(err as Error).message.split('\n')[0]}`);
  }
  if (pageErrors.length > 0) throw new BenchError(`the page threw: ${pageErrors[0]}`);

  const stats = (await page.evaluate(() => (globalThis as any).__provit.stats())) as {
    components: Record<string, ComponentStat>;
  };
  return {
    value,
    digests: outputs.map((o) => o.digest),
    previews: outputs.map((o) => o.preview),
    browser: browser.version(),
    components: stats.components,
    sourceFiles: code.sourceFiles,
    otherRenderers: code.otherRenderers,
  };
}

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_MODE } from '../env.js';
import { digest, preview } from './canonical.mjs';
import { BenchError } from './errors.js';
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
  /** Repository files that went into the bundle (not node_modules), relative to the checkout. */
  sourceFiles: string[];
}

interface Bundle {
  code: string;
  sourceFiles: string[];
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
  try {
    const result = await build({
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
    });
    const sourceFiles = Object.keys(result.metafile.inputs)
      .filter((f) => !f.startsWith('<') && !f.split('/').includes('node_modules'))
      .map((f) => path.relative(root, path.resolve(root, f)))
      .filter((f) => !f.startsWith('..'));
    return { code: result.outputFiles[0]!.text, sourceFiles };
  } catch (err) {
    const e = err as { errors?: { text: string; location?: { file: string; line: number } }[]; message: string };
    const detail = e.errors?.map((m) => `${m.location ? `${m.location.file}:${m.location.line} ` : ''}${m.text}`).join('\n') ?? e.message;
    throw new BenchError(`could not bundle ${spec.component.module} for the browser:\n${detail}`);
  }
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

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof launch>>['newPage']>>;

async function perform(page: Page, step: Interaction): Promise<void> {
  const target = page.locator(step.selector).first();
  if (step.type === 'type') await target.pressSequentially(step.text);
  else if (step.type === 'click') await target.click();
  else await target.press(step.key);
}

/**
 * One run: a fresh Chrome process and profile, the component bundled from this checkout, the page
 * offline. Latency is timed by this process's clock around each interaction; render time and render
 * count come from the page (the React Profiler and the DevTools hook), and the equivalence digests
 * are of the DOM as Chrome reports it, read from outside the page.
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
  const settle = () => page.evaluate(() => (globalThis as any).__provit.settle());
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
  try {
    await page.setContent('<!doctype html><meta charset="utf-8"><div id="root"></div>');
    await page.addScriptTag({ content: code.code });
    if (spec.includeMount) await page.evaluate(() => (globalThis as any).__provit.reset());
    await page.evaluate((props) => (globalThis as any).__provit.mount(props), spec.props as Record<string, unknown>);

    await assertNoThrow();
    outputs.push(await snapshot()); // the DOM as mounted, before any warm-up changes it

    for (const step of spec.warmup) {
      await perform(page, step);
      await settle();
      await assertNoThrow();
    }
    if (!spec.includeMount) await page.evaluate(() => (globalThis as any).__provit.reset());

    for (const step of spec.interactions) {
      const start = process.hrtime.bigint();
      await perform(page, step);
      await settle();
      latency += Number(process.hrtime.bigint() - start) / 1e6;
      await assertNoThrow();
      outputs.push(await snapshot());
    }
  } catch (err) {
    if (pageErrors.length > 0) throw new BenchError(`the page threw: ${pageErrors[0]}`);
    throw err instanceof BenchError ? err : new BenchError(`React run failed: ${(err as Error).message.split('\n')[0]}`);
  }
  if (pageErrors.length > 0) throw new BenchError(`the page threw: ${pageErrors[0]}`);

  const stats = (await page.evaluate(() => (globalThis as any).__provit.stats())) as {
    renders: number;
    renderTime: number;
    components: Record<string, ComponentStat>;
  };
  const value = spec.metric === 'render-count' ? stats.renders : spec.metric === 'render-time' ? stats.renderTime : latency;
  return {
    value,
    digests: outputs.map((o) => o.digest),
    previews: outputs.map((o) => o.preview),
    browser: browser.version(),
    components: stats.components,
    sourceFiles: code.sourceFiles,
  };
}

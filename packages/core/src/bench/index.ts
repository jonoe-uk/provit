import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_MODE } from '../env.js';
import { BenchError, NonDeterministicError } from './errors.js';
import { assertRuns, outputCount, type BenchSpec } from './spec.js';
import { metricKind, type Metric } from '../metrics.js';
import type { ComponentStat } from './react.js';

export { parseSpec, BenchSpecSchema, assertInside, assertRuns, isReactSpec, outputCount, type BenchSpec, type NodeSpec, type ReactSpec } from './spec.js';
export { BenchError, NonDeterministicError };
export type { ComponentStat };

const RUNNER = fileURLToPath(new URL('./runner.mjs', import.meta.url));

export interface RunOnce {
  /**
   * The metric's value for this run: milliseconds (Node: import time plus the timed pass, measured by the
   * parent's clock from the runner's phase markers; React: see ReactSpec) or an exact count.
   */
  value: number;
  digests: string[];
  previews: string[];
  /** React runs only: what the scan ranks, and the browser that measured. */
  react?: { browser: string; components: Record<string, ComponentStat>; sourceFiles: string[]; otherRenderers: string[] };
}

export interface BenchResult {
  /** One sample per run: ms, or a count for count metrics. */
  samples: number[];
  digests: string[];
  previews: string[];
}

type Phase = 'start' | 'imported' | 'timed' | 'timed-end';
const PHASES: readonly Phase[] = ['start', 'imported', 'timed', 'timed-end'];

type Result = { ok: true; digests: string[]; previews: string[] } | { ok: false; error: string };

/** Longest line the marker pipe may hold unterminated, and so the longest result accepted. */
const MAX_LINE = 2 ** 20;

export interface RunOnceOptions {
  /** Extra Node flags for the child, e.g. `--cpu-prof` for scan. Never used for timed benchmark runs. */
  execArgv?: string[];
  /** Wait for the child to exit on its own (so a profile gets written) instead of killing it on reply. */
  waitForExit?: boolean;
}

/**
 * One pass over the spec's inputs in a fresh Node process, with `root` as the checkout.
 *
 * There is no IPC channel (a hostile target can write junk to one and crash this process). The job goes
 * in over stdin; the runner marks its phases and returns its result on one ordered pipe (fd 4), written
 * with a function captured before the target loads and carrying a nonce the target never sees. The
 * parent timestamps each marker as it arrives, so code in the child can neither shorten a phase nor
 * forge a marker, and junk it writes to the pipe is ignored.
 */
export async function runOnce(root: string, spec: BenchSpec, extra: RunOnceOptions = {}): Promise<RunOnce> {
  if (spec.kind === 'react') {
    // Loaded on demand: esbuild and playwright-core are only needed for React specs.
    const { runReactOnce } = await import('./react.js');
    const run = await runReactOnce(root, spec);
    return { value: run.value, digests: run.digests, previews: run.previews, react: { browser: run.browser, components: run.components, sourceFiles: run.sourceFiles, otherRenderers: run.otherRenderers } };
  }
  return runNodeOnce(root, spec, extra);
}

/** The browser a React spec will be measured in, for the environment record. Undefined for Node specs. */
export async function probeBrowser(spec: BenchSpec): Promise<string | undefined> {
  if (spec.kind !== 'react') return undefined;
  const { browserVersion } = await import('./react.js');
  return browserVersion();
}

/** The Node benchmark: one fresh process, the parent's clock. */
function runNodeOnce(root: string, spec: Extract<BenchSpec, { kind: 'node' }>, extra: RunOnceOptions): Promise<RunOnce> {
  return new Promise((resolve, reject) => {
    // NODE_OPTIONS, NODE_PATH, NODE_COMPILE_CACHE and friends silently change how the measured
    // process runs and are not part of the environment check, so no NODE_* variable reaches the child.
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_')));
    const nonce = randomBytes(16).toString('hex');
    // A fresh, empty temp directory per run, so a fix cannot keep a cache there that the next run reads.
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'provit-run-'));
    // spawn, not fork: fork adds an IPC channel on fd 3. Replacing execArgv keeps a loader such as tsx
    // out of the measured process.
    const child = spawn(process.execPath, ['--expose-gc', ...(extra.execArgv ?? []), RUNNER], {
      cwd: root,
      env: { ...cleanEnv, NODE_ENV: BUILD_MODE, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
      stdio: ['pipe', 'ignore', 'pipe', 'ignore', 'pipe'],
    });

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });

    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!extra.waitForExit) child.kill('SIGKILL'); // never leave an orphan running through later runs
      rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      fn();
    };

    let timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new BenchError(`benchmark run timed out after ${spec.timeoutMs} ms`)));
    }, spec.timeoutMs);

    const stamps: Partial<Record<Phase, bigint>> = {};
    let result: Result | undefined;
    let pending = '';

    const settle = () => {
      const r = result!;
      if (!r.ok) return reject(new BenchError(String(r.error)));
      const t = stamps;
      const inOrder = PHASES.every((p) => t[p] !== undefined);
      const plausible =
        inOrder &&
        Array.isArray(r.digests) && r.digests.length === spec.inputs.length && r.digests.every((d) => typeof d === 'string') &&
        Array.isArray(r.previews) && r.previews.length === spec.inputs.length && r.previews.every((d) => typeof d === 'string');
      if (!plausible) return reject(new BenchError('benchmark runner returned a malformed result'));
      const ms = Number(t.imported! - t.start! + (t['timed-end']! - t.timed!)) / 1e6;
      resolve({ value: ms, digests: r.digests, previews: r.previews });
    };

    const tampered = (what: string) =>
      finish(() => reject(new BenchError(`${what}: the measured code is writing to the runner's private pipe, so this run cannot be trusted`)));

    // Lines are "<nonce> <phase>" and one "<nonce> result <json>". Anything without the nonce is ignored.
    // The honest runner writes each marker once, so a second one with the nonce can only come from the
    // measured code (which can learn the nonce, e.g. from a heap snapshot): the run fails, it is not used.
    const handleLine = (raw: string, arrived: bigint) => {
      const at = raw.indexOf(`${nonce} `);
      if (settled || at === -1) return;
      if (result) return tampered('a second message after the result');
      const rest = raw.slice(at + nonce.length + 1);
      if (rest.startsWith('result ')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rest.slice('result '.length));
        } catch {
          parsed = undefined;
        }
        const shaped = typeof parsed === 'object' && parsed !== null && typeof (parsed as { ok?: unknown }).ok === 'boolean';
        result = shaped ? (parsed as Result) : { ok: false, error: 'benchmark runner returned a malformed result' };
        if (extra.waitForExit) {
          // The run is done; only the exit (and the profile write) remains, so swap the run timeout for a short grace period.
          clearTimeout(timer);
          timer = setTimeout(() => {
            child.kill('SIGKILL');
            finish(() => reject(new BenchError('the profiled process did not exit after finishing')));
          }, 15_000);
        } else {
          finish(settle);
        }
        return;
      }
      const index = PHASES.indexOf(rest as Phase);
      if (index === -1) return;
      if (stamps[rest as Phase] !== undefined) return tampered(`marker "${rest}" was written twice`);
      if (index > 0 && stamps[PHASES[index - 1]!] === undefined) return tampered(`marker "${rest}" came out of order`);
      stamps[rest as Phase] = arrived;
    };

    child.stdio[4]?.on('data', (chunk: Buffer) => {
      const arrived = process.hrtime.bigint();
      try {
        // Only look for line ends in the new chunk: a target flooding the pipe without newlines must not
        // make this callback slow, which would delay the timestamp of the markers behind the flood.
        const text = chunk.toString('latin1');
        const end = text.lastIndexOf('\n');
        if (end === -1) {
          pending += text;
          if (pending.length > MAX_LINE) pending = '';
          return;
        }
        const complete = pending + text.slice(0, end);
        pending = text.slice(end + 1);
        for (const line of complete.split('\n')) handleLine(line, arrived);
      } catch (err) {
        finish(() => reject(new BenchError(`benchmark runner output could not be read: ${(err as Error).message}`)));
      }
    });

    child.once('error', (err) => finish(() => reject(err)));
    // 'close', not 'exit': it comes after the pipes are drained, so a result written just before exit is never missed.
    child.once('close', (code, signal) => {
      if (result) return finish(settle);
      finish(() =>
        reject(new BenchError(`benchmark process exited (code ${code}, signal ${signal}) without a result\n${stderr}`)),
      );
    });

    child.stdin?.on('error', () => undefined); // the child may exit before reading
    child.stdin?.end(`${JSON.stringify({ root, spec, nonce })}\n`);
  });
}

/** Collects the runs of one checkout and insists they all give the same answers. */
class Collector {
  readonly samples: number[] = [];
  private reference: RunOnce | undefined;

  constructor(private readonly metric: Metric) {}

  add(result: RunOnce): void {
    // An exact count has no noise to hide behind: a count that differs between runs of the same code
    // would let any change look like a drop, so it must repeat exactly.
    if (metricKind(this.metric) === 'count' && this.samples.length > 0 && result.value !== this.samples[0]) {
      throw new NonDeterministicError(
        `the ${this.metric} changed between runs of the same code (${this.samples[0]} then ${result.value}); ` +
          'an exact count must repeat for any change in it to mean something' +
          (this.metric === 'render-count' ? '. Concurrent updates (useDeferredValue, startTransition) are one cause: React restarts them at varying points' : ''),
      );
    }
    if (!this.reference) {
      this.reference = result;
    } else if (result.digests.join() !== this.reference.digests.join()) {
      const index = result.digests.findIndex((d, i) => d !== this.reference!.digests[i]);
      throw new NonDeterministicError(
        `outputs changed between runs for input ${index} (${this.reference.previews[index]} then ${result.previews[index]}); ` +
          'the target must be deterministic for the differential check to mean anything',
      );
    }
    this.samples.push(result.value);
  }

  result(): BenchResult {
    return { samples: this.samples, digests: this.reference!.digests, previews: this.reference!.previews };
  }
}

export interface RunOptions {
  runs?: number;
  onRun?: (info: { run: number; of: number; value: number; metric: Metric }) => void;
}

/**
 * Runs the spec `runs` times, each in a fresh process. Every run must produce identical outputs:
 * a benchmark whose answers change between runs cannot be checked for equivalence.
 */
export async function runBenchmark(root: string, spec: BenchSpec, opts: RunOptions = {}): Promise<BenchResult> {
  const runs = assertRuns(opts.runs ?? spec.runs);
  const collector = new Collector(spec.metric);
  for (let run = 1; run <= runs; run++) {
    const result = await runOnce(root, spec);
    collector.add(result);
    opts.onRun?.({ run, of: runs, value: result.value, metric: spec.metric });
  }
  return collector.result();
}

export interface InterleavedOptions {
  runs?: number;
  onRun?: (info: { side: 'base' | 'fix'; run: number; of: number; value: number; metric: Metric }) => void;
  /**
   * Called after every single run, before the next one starts. Throw to abort. Used to check that a
   * run did not change either checkout: with runs interleaved, the fix's code executes right next to
   * main's files, so a change to main between runs has to be caught between runs, not at the end.
   */
  afterRun?: (info: { side: 'base' | 'fix' }) => Promise<void>;
}

/**
 * Measures two checkouts in alternating order (base, fix, fix, base, base, fix, ...) in the same
 * session, so machine drift, thermal throttling and background load hit both sides alike instead of
 * one side being measured minutes after the other.
 */
export async function runInterleaved(
  baseRoot: string,
  fixRoot: string,
  spec: BenchSpec,
  opts: InterleavedOptions = {},
): Promise<{ base: BenchResult; fix: BenchResult }> {
  const runs = assertRuns(opts.runs ?? spec.runs);
  const collectors = { base: new Collector(spec.metric), fix: new Collector(spec.metric) };
  const roots = { base: baseRoot, fix: fixRoot };
  let baseRenderers: string[] = []; // the first run is always the base
  for (let run = 1; run <= runs; run++) {
    const order: ('base' | 'fix')[] = run % 2 === 1 ? ['base', 'fix'] : ['fix', 'base'];
    for (const side of order) {
      const result = await runOnce(roots[side], spec);
      // Components run by another renderer are missing from the render count and time, so a fix may not bring one in.
      if (result.react && spec.metric !== 'interaction-latency') {
        if (side === 'base') baseRenderers = result.react.otherRenderers;
        const added = result.react.otherRenderers.filter((name) => !baseRenderers.includes(name));
        if (added.length > 0) {
          throw new BenchError(`the fix renders through ${added.join(', ')}, which main does not use: those renders would not be measured`);
        }
      }
      collectors[side].add(result);
      opts.onRun?.({ side, run, of: runs, value: result.value, metric: spec.metric });
      await opts.afterRun?.({ side });
    }
  }
  return { base: collectors.base.result(), fix: collectors.fix.result() };
}

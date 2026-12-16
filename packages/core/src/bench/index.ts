import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BUILD_MODE } from '../env.js';
import { assertRuns, type BenchSpec } from './spec.js';

export { parseSpec, BenchSpecSchema, assertInside, assertRuns, type BenchSpec } from './spec.js';

const RUNNER = fileURLToPath(new URL('./runner.mjs', import.meta.url));

export class BenchError extends Error {}
export class NonDeterministicError extends BenchError {}

export interface RunOnce {
  ms: number;
  digests: string[];
  previews: string[];
}

export interface BenchResult {
  /** One sample per run, in ms. */
  samples: number[];
  digests: string[];
  previews: string[];
}

type Reply = { nonce?: string } & ({ ok: true } & RunOnce | { ok: false; error: string });

export interface RunOnceOptions {
  /** Extra Node flags for the child, e.g. `--cpu-prof` for scan. Never used for timed benchmark runs. */
  execArgv?: string[];
  /** Wait for the child to exit on its own (so a profile gets written) instead of killing it on reply. */
  waitForExit?: boolean;
}

/** One timed pass over the spec's inputs in a fresh Node process, with `root` as the checkout. */
export function runOnce(root: string, spec: BenchSpec, extra: RunOnceOptions = {}): Promise<RunOnce> {
  return new Promise((resolve, reject) => {
    // NODE_OPTIONS, NODE_PATH, NODE_COMPILE_CACHE and friends silently change how the measured
    // process runs and are not part of the environment check, so no NODE_* variable reaches the child.
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_')));
    const nonce = randomBytes(16).toString('hex');
    const child = fork(RUNNER, [], {
      cwd: root,
      env: { ...cleanEnv, NODE_ENV: BUILD_MODE },
      // Replace the parent's execArgv so a loader such as tsx never leaks into the measured process.
      execArgv: ['--expose-gc', ...(extra.execArgv ?? [])],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });

    let settled = false;
    let pendingSettle: (() => void) | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!extra.waitForExit) child.kill('SIGKILL'); // never leave an orphan running through later runs
      fn();
    };

    let timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new BenchError(`benchmark run timed out after ${spec.timeoutMs} ms`)));
    }, spec.timeoutMs);

    child.on('message', (reply: Reply) => {
      // Only the runner knows the nonce. A message from the measured code itself is ignored.
      if (reply?.nonce !== nonce) return;
      const settle = () => {
        if (!reply.ok) return reject(new BenchError(reply.error));
        const plausible =
          Number.isFinite(reply.ms) &&
          reply.ms >= 0 &&
          Array.isArray(reply.digests) &&
          reply.digests.length === spec.inputs.length &&
          Array.isArray(reply.previews) &&
          reply.previews.length === spec.inputs.length;
        if (plausible) resolve({ ms: reply.ms, digests: reply.digests, previews: reply.previews });
        else reject(new BenchError('benchmark runner returned a malformed result'));
      };
      if (extra.waitForExit) {
        // The run is done; only the exit (and the profile write) remains, so swap the run timeout for a short grace period.
        pendingSettle = settle;
        clearTimeout(timer);
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          finish(() => reject(new BenchError('the profiled process did not exit after finishing')));
        }, 15_000);
      } else {
        finish(settle);
      }
    });
    child.once('error', (err) => finish(() => reject(err)));
    child.once('exit', (code, signal) => {
      if (pendingSettle) return finish(pendingSettle);
      finish(() =>
        reject(new BenchError(`benchmark process exited (code ${code}, signal ${signal}) without a result\n${stderr}`)),
      );
    });

    child.send({ root, spec, nonce });
  });
}

export interface RunOptions {
  runs?: number;
  onRun?: (info: { run: number; of: number; ms: number }) => void;
}

/**
 * Runs the spec `runs` times, each in a fresh process. Every run must produce identical outputs:
 * a benchmark whose answers change between runs cannot be checked for equivalence.
 */
export async function runBenchmark(root: string, spec: BenchSpec, opts: RunOptions = {}): Promise<BenchResult> {
  const runs = assertRuns(opts.runs ?? spec.runs);
  const samples: number[] = [];
  let reference: RunOnce | undefined;

  for (let run = 1; run <= runs; run++) {
    const result = await runOnce(root, spec);
    if (!reference) {
      reference = result;
    } else if (result.digests.join() !== reference.digests.join()) {
      const index = result.digests.findIndex((d, i) => d !== reference!.digests[i]);
      throw new NonDeterministicError(
        `outputs changed between runs for input ${index} (${reference.previews[index]} then ${result.previews[index]}); ` +
          'the target must be deterministic for the differential check to mean anything',
      );
    }
    samples.push(result.ms);
    opts.onRun?.({ run, of: runs, ms: result.ms });
  }

  return { samples, digests: reference!.digests, previews: reference!.previews };
}

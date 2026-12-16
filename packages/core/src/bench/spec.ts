import path from 'node:path';
import { z } from 'zod';
import { canonicalise } from './canonical.mjs';

const ArgList = z.array(z.json());

/**
 * A benchmark spec is plain JSON, never code, so reading it from main cannot execute anything
 * from the fix branch. Inputs are argument lists passed to the target function.
 *
 * One run = one fresh Node process doing one timed pass over `inputs`. Fresh processes stop a
 * memoised fix from looking fast just because an earlier run filled its cache.
 */
export const BenchSpecSchema = z.object({
  name: z.string().min(1),
  metric: z.literal('time-ms').default('time-ms'),
  target: z.object({
    /** Path relative to the repository root. */
    module: z.string().min(1),
    export: z.string().min(1).default('default'),
  }),
  inputs: z.array(ArgList).min(1),
  /** Optional JIT warm-up on inputs that differ from the timed ones. */
  warmup: z
    .object({
      inputs: z.array(ArgList).min(1),
      passes: z.number().int().min(1).max(100).default(3),
    })
    .optional(),
  runs: z.number().int().min(3).max(100).default(10),
  timeoutMs: z.number().int().positive().max(600_000).default(60_000),
});

export type BenchSpec = z.infer<typeof BenchSpecSchema>;

export function parseSpec(text: string): BenchSpec {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(`benchmark spec is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = BenchSpecSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`benchmark spec is invalid: ${z.prettifyError(parsed.error)}`);
  }
  assertInside(parsed.data.target.module);
  const timed = new Set(parsed.data.inputs.map((a) => canonicalise(a)));
  const overlap = parsed.data.warmup?.inputs.find((a) => timed.has(canonicalise(a)));
  if (overlap) {
    throw new Error(
      `benchmark spec is invalid: warm-up input ${JSON.stringify(overlap)} is also a timed input, ` +
        'which would let a cache filled during warm-up make a fix look faster',
    );
  }
  return parsed.data;
}

/** The run count is part of the rule ("median of 10"), so an override must stay in the schema's range. */
export function assertRuns(runs: number): number {
  if (!Number.isInteger(runs) || runs < 3 || runs > 100) {
    throw new RangeError(`runs must be an integer from 3 to 100, got ${runs}`);
  }
  return runs;
}

/** Reject absolute paths and `..` so a spec cannot point outside the checkout it runs in. */
export function assertInside(relPath: string): string {
  const normalised = path.posix.normalize(relPath.replaceAll('\\', '/'));
  if (path.isAbsolute(relPath) || normalised === '..' || normalised.startsWith('../')) {
    throw new Error(`path must stay inside the repository: ${relPath}`);
  }
  return normalised;
}

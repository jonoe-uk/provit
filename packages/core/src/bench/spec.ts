import path from 'node:path';
import { z } from 'zod';
import { REACT_METRICS } from '../metrics.js';
import { canonicalise } from './canonical.mjs';

const ArgList = z.array(z.json());

/**
 * A benchmark spec is plain JSON, never code, so reading it from main cannot execute anything
 * from the fix branch. Inputs are argument lists passed to the target function.
 *
 * One run = one fresh Node process doing one timed pass over `inputs`. Fresh processes stop a
 * memoised fix from looking fast just because an earlier run filled its cache.
 */
const Common = {
  name: z.string().min(1),
  runs: z.number().int().min(3).max(100).default(10),
  timeoutMs: z.number().int().positive().max(600_000).default(60_000),
};

/** A Node function benchmark. Specs written before React support have no `kind` and mean this. */
export const NodeSpecSchema = z.object({
  ...Common,
  kind: z.literal('node'),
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
});

/** One user action on the rendered page. The selector is a CSS selector, never code. */
export const InteractionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('type'), selector: z.string().min(1).max(200), text: z.string().min(1).max(200) }),
  z.object({ type: z.literal('click'), selector: z.string().min(1).max(200) }),
  z.object({ type: z.literal('press'), selector: z.string().min(1).max(200), key: z.string().min(1).max(40) }),
]);
export type Interaction = z.infer<typeof InteractionSchema>;

/**
 * A React benchmark: mount a component with fixed props in headless Chrome, perform the interactions
 * and measure ONE metric. One metric per spec keeps a comparison, a report and its trailers about one
 * number; a repository carries one spec per metric it cares about.
 *
 *   render-time          time in React's render phase over the measured part, from V8's CPU samples (ms)
 *   render-count         component renders React carried out over the measured part, from V8's call counts (exact count)
 *   interaction-latency  time from performing each interaction until the page has settled (ms, summed)
 *
 * The measured part is the interactions; with `includeMount` it is the initial mount (no interactions
 * needed, and no warm-up, since the mount is what is being measured). Warm-up interactions run first
 * and are not measured: the first interaction in a fresh page is cold and would swamp the signal.
 */
export const ReactSpecSchema = z.object({
  ...Common,
  kind: z.literal('react'),
  metric: z.enum(REACT_METRICS),
  component: z.object({
    module: z.string().min(1),
    export: z.string().min(1).default('default'),
  }),
  props: z.record(z.string(), z.json()).default({}),
  includeMount: z.boolean().default(false),
  warmup: z.array(InteractionSchema).max(20).default([]),
  interactions: z.array(InteractionSchema).max(50).default([]),
});

export const BenchSpecSchema = z.discriminatedUnion('kind', [NodeSpecSchema, ReactSpecSchema]);

export type NodeSpec = z.infer<typeof NodeSpecSchema>;
export type ReactSpec = z.infer<typeof ReactSpecSchema>;
export type BenchSpec = NodeSpec | ReactSpec;

export const isReactSpec = (spec: BenchSpec): spec is ReactSpec => spec.kind === 'react';

/** How many outputs (digests) one run of the spec produces: the equivalence check compares them one by one. */
export function outputCount(spec: BenchSpec): number {
  return spec.kind === 'node' ? spec.inputs.length : 1 + spec.interactions.length;
}

export function parseSpec(text: string): BenchSpec {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(`benchmark spec is not valid JSON: ${(err as Error).message}`);
  }
  // Specs from before React support have no `kind`.
  if (typeof json === 'object' && json !== null && !Array.isArray(json) && !('kind' in json)) {
    json = { ...json, kind: 'node' };
  }
  const parsed = BenchSpecSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`benchmark spec is invalid: ${z.prettifyError(parsed.error)}`);
  }
  const spec = parsed.data;
  if (spec.kind === 'react') {
    assertInside(spec.component.module);
    if (!spec.includeMount && spec.interactions.length === 0) {
      throw new Error('benchmark spec is invalid: a React spec needs at least one interaction, or includeMount: true');
    }
    if (spec.includeMount && spec.warmup.length > 0) {
      throw new Error('benchmark spec is invalid: includeMount measures the first render, so there is nothing to warm up');
    }
    if (spec.metric === 'interaction-latency' && (spec.includeMount || spec.interactions.length === 0)) {
      throw new Error('benchmark spec is invalid: interaction-latency needs interactions and measures them, not the mount');
    }
    return spec;
  }
  assertInside(spec.target.module);
  const timed = new Set(spec.inputs.map((a) => canonicalise(a)));
  const overlap = spec.warmup?.inputs.find((a) => timed.has(canonicalise(a)));
  if (overlap) {
    throw new Error(
      `benchmark spec is invalid: warm-up input ${JSON.stringify(overlap)} is also a timed input, ` +
        'which would let a cache filled during warm-up make a fix look faster',
    );
  }
  return spec;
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

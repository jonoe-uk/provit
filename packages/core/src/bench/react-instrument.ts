import { readFile } from 'node:fs/promises';
import type { Plugin } from 'esbuild';
import { BenchError } from './errors.js';

/**
 * Makes React's own work recognisable to V8, so render count and render time can be read over the
 * DevTools protocol instead of from JavaScript in the page, which the measured code could patch.
 *
 * Only React's renderer file is touched, in memory, as it is bundled:
 *   - where React marks a component as having performed work, it also calls an empty marker function.
 *     V8 counts the calls.
 *   - the two functions that run the render phase get a distinctive name. V8's CPU profiler reports
 *     the samples taken beneath them.
 * The names carry a nonce so they cannot clash with the app's own. Measured code that looks for them
 * can only define more functions so named, which adds to its own count or time and never lowers it.
 *
 * This depends on React's source. Every anchor must be found exactly once, so a React version that
 * moves them stops the run with an error instead of giving a wrong number.
 */

/** React sets PerformedWork in each of these, once the component has rendered and did not bail out. */
const COMPONENT_UPDATERS = ['updateForwardRef', 'updateFunctionComponent', 'replayFunctionComponent', 'updateClassComponent'];
/** These set it too, but for wrappers (memo, a context consumer) that are not components of their own. */
const UNCOUNTED = ['updateMemoComponent', 'beginWork'];
const RENDER_PHASE = ['renderRootSync', 'renderRootConcurrent'];
const PERFORMED_WORK = /\(?\bworkInProgress\.flags \|= 1\b(?!\d)\)?/g;

export interface InstrumentNames {
  /** Called once for each component render. */
  marker: string;
  /** The functions the render phase runs in. */
  renderPhase: string[];
}

export function instrumentNames(nonce: string): InstrumentNames {
  return { marker: `provitRendered_${nonce}`, renderPhase: RENDER_PHASE.map((name) => `${name}_${nonce}`) };
}

const unsupported = (what: string) =>
  new BenchError(
    `cannot measure renders with this version of react-dom: ${what}. ` +
      'PROVIT reads React internals and stops rather than report a wrong number; use a React version PROVIT supports.',
  );

/** The renderer's source with the marker calls and names in place. Throws if React is not laid out as expected. */
export function instrumentReact(source: string, nonce: string): string {
  const { marker } = instrumentNames(nonce);
  let text = source;
  // A mark anywhere else is a kind of component this does not know, whose renders would go uncounted.
  for (const mark of source.matchAll(PERFORMED_WORK)) {
    const owner = [...source.slice(0, mark.index).matchAll(/\nfunction ([\w$]+)\(/g)].at(-1)?.[1] ?? 'the top level';
    if (!COMPONENT_UPDATERS.includes(owner) && !UNCOUNTED.includes(owner)) throw unsupported(`unexpected PerformedWork mark in ${owner}`);
  }
  for (const name of COMPONENT_UPDATERS) {
    const start = text.indexOf(`\nfunction ${name}(`);
    const end = start === -1 ? -1 : text.indexOf('\n}\n', start);
    if (end === -1 || text.indexOf(`\nfunction ${name}(`, start + 1) !== -1) throw unsupported(`expected one function ${name}`);
    const body = text.slice(start, end);
    const marks = body.match(PERFORMED_WORK) ?? [];
    if (marks.length !== 1) throw unsupported(`expected one PerformedWork mark in ${name}, found ${marks.length}`);
    text = text.slice(0, start) + body.replace(PERFORMED_WORK, `${marker}(workInProgress.flags |= 1)`) + text.slice(end);
  }
  for (const name of RENDER_PHASE) {
    if (text.split(`\nfunction ${name}(`).length !== 2) throw unsupported(`expected one function ${name}`);
    text = text.replace(new RegExp(`\\b${name}\\b`, 'g'), `${name}_${nonce}`);
  }
  return `${text}\nfunction ${marker}() {}\n`;
}

/** Instruments the profiling renderer as esbuild loads it. `loaded` lists the files it was applied to. */
export function instrumentPlugin(nonce: string, loaded: string[]): Plugin {
  return {
    name: 'provit-instrument-react',
    setup(build) {
      build.onLoad({ filter: /[\\/]react-dom-profiling\.profiling\.js$/ }, async (args) => {
        loaded.push(args.path);
        try {
          return { contents: instrumentReact(await readFile(args.path, 'utf8'), nonce), loader: 'js' };
        } catch (err) {
          return { errors: [{ text: (err as Error).message }] };
        }
      });
    },
  };
}

interface Coverage {
  result: { functions: { functionName: string; ranges: { count: number }[] }[] }[];
}

/** How often React rendered a component, from V8's call counts. A function not called since the last reading is absent. */
export function rendersFromCoverage(coverage: Coverage, names: InstrumentNames): number {
  return coverage.result
    .flatMap((script) => script.functions)
    .filter((fn) => fn.functionName === names.marker)
    .reduce((sum, fn) => sum + (fn.ranges[0]?.count ?? 0), 0);
}

export interface CpuProfile {
  nodes: { id: number; callFrame: { functionName: string }; children?: number[] }[];
  samples?: number[];
  timeDeltas?: number[];
}

/** V8 keeps only the innermost 255 or so frames of a sample, so a stack this deep may have lost its outer ones. */
const TRUNCATED_DEPTH = 250;

/**
 * Time spent in React's render phase (ms): the samples with a render-phase function on the stack.
 * Two kinds of sample cannot show one, and are counted so that neither is a way to hide work:
 * garbage collection, which has no stack and goes with the sample before it, and a stack so deep
 * that V8 cut off its outer frames.
 */
export function renderTimeFromProfile(profile: CpuProfile, names: InstrumentNames): number {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const rendering = new Map<number, boolean>();
  const gc = new Set<number>();
  const visit: { id: number; inRender: boolean; depth: number }[] = [{ id: profile.nodes[0]!.id, inRender: false, depth: 0 }];
  while (visit.length > 0) {
    const { id, inRender, depth } = visit.pop()!;
    const { callFrame, children = [] } = nodes.get(id)!;
    const now = inRender || names.renderPhase.includes(callFrame.functionName);
    rendering.set(id, now || depth >= TRUNCATED_DEPTH);
    if (callFrame.functionName === '(garbage collector)') gc.add(id);
    for (const child of children) visit.push({ id: child, inRender: now, depth: depth + 1 });
  }
  let us = 0;
  let previous = false;
  (profile.samples ?? []).forEach((id, i) => {
    const now = gc.has(id) ? previous : (rendering.get(id) ?? false);
    if (now) us += Math.max(0, profile.timeDeltas?.[i] ?? 0);
    previous = now;
  });
  return us / 1000;
}

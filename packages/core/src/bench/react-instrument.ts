import { readFile } from 'node:fs/promises';
import path from 'node:path';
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

export interface InstrumentNames {
  /** Called once for each component render. */
  marker: string;
  /** The functions the render phase runs in. */
  renderPhase: [sync: string, concurrent: string];
}

export function instrumentNames(nonce: string): InstrumentNames {
  return { marker: `provitRendered_${nonce}`, renderPhase: [`provitRenderSync_${nonce}`, `provitRenderConcurrent_${nonce}`] };
}

const unsupported = (what: string) =>
  new BenchError(
    `cannot measure renders with this version of react-dom: ${what}. ` +
      'PROVIT reads React internals and stops rather than report a wrong number; use a React version PROVIT supports.',
  );

/** Gives a function of React's a new name, at its definition and wherever it is called. Any other use is unexpected. */
function rename(text: string, from: string, to: string): string {
  const name = from.replaceAll('$', '\\$');
  const uses = text.match(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, 'g'))?.length ?? 0;
  const calls = new RegExp(`(?<![\\w$.])${name}(?=\\()`, 'g');
  if (uses < 2 || text.match(calls)?.length !== uses) throw unsupported(`unexpected use of ${from}`);
  return text.replace(calls, () => to);
}

/** React 19's production code is readable: its functions are found by name. */
const REACT_19 = {
  performedWork: /\bworkInProgress\.flags \|= 1\b/g,
  /** React sets PerformedWork in each of these, once the component has rendered and did not bail out. */
  counted: ['updateForwardRef', 'updateFunctionComponent', 'replayFunctionComponent', 'updateClassComponent'],
  /** These set it too, but for wrappers (memo, a context consumer) that are not components of their own. */
  uncounted: ['updateMemoComponent', 'beginWork'],
  renderPhase: ['renderRootSync', 'renderRootConcurrent'],
};

function instrument19(source: string, { marker, renderPhase }: InstrumentNames): string {
  const found: string[] = [];
  let text = source.replace(REACT_19.performedWork, (mark, index: number) => {
    const owner = [...source.slice(0, index).matchAll(/\nfunction ([\w$]+)\(/g)].at(-1)?.[1] ?? 'the top level';
    if (REACT_19.uncounted.includes(owner)) return mark;
    // A mark anywhere else is a kind of component this does not know, whose renders would go uncounted.
    if (!REACT_19.counted.includes(owner)) throw unsupported(`unexpected PerformedWork mark in ${owner}`);
    found.push(owner);
    return `${marker}(${mark})`;
  });
  for (const name of REACT_19.counted) {
    const marks = found.filter((owner) => owner === name).length;
    if (marks !== 1) throw unsupported(`expected one PerformedWork mark in ${name}, found ${marks}`);
  }
  REACT_19.renderPhase.forEach((name, i) => {
    if (text.split(`\nfunction ${name}(`).length !== 2) throw unsupported(`expected one function ${name}`);
    text = rename(text, name, renderPhase[i]!);
  });
  return text;
}

const FIRST_RENDER = 'first render of a function component';

/**
 * React 18's production code is minified, and its names differ from release to release, so its places
 * are found by the code around them. Each pattern is matched against the text that leads up to a mark.
 */
const REACT_18 = {
  performedWork: /\b[\w$]+\.flags\|=1(?![\w.])/g,
  counted: {
    forwardRef: /function [\w$]+\(a,b,c,d,e\)\{c=c\.render;[^{}]*$/,
    'function component': /function [\w$]+\(a,b,c,d,e\)\{var f=[\w$]+\(c\)\?[\w$]+:[\w$]+\.current;[^{}]*$/,
    [FIRST_RENDER]: /case 2:var d=b\.type;[^{}]*;e=[\w$]+\(null,b,d,a,e,c\);var f=[\w$]+\(\);[\w$]+\(\);$/,
    'class component': /h=d\.render\(\),[\w$]+\(\);$/,
  },
  uncounted: {
    memo: /if\(c\(g,d\)&&a\.ref===b\.ref\)return [\w$]+\(a,b,e\)\}$/,
    'context consumer': /[\w$]+\(b\),d=d\(e\),[\w$]+\(\),$/,
  },
  /** workLoopSync and workLoopConcurrent: all the work of the render phase happens beneath them. */
  renderPhase: [
    /function ([\w$]+)\(\)\{for\(;null!==([\w$]+);\)([\w$]+)\(\2\)\}/g,
    /function ([\w$]+)\(\)\{for\(;null!==([\w$]+)&&![\w$]+\(\);\)([\w$]+)\(\2\)\}/g,
  ],
};

function instrument18(source: string, { marker, renderPhase }: InstrumentNames): string {
  const kinds = { ...REACT_18.counted, ...REACT_18.uncounted };
  const found: string[] = [];
  let text = source.replace(REACT_18.performedWork, (mark, index: number) => {
    // The minifier breaks lines at arbitrary places.
    const before = source.slice(Math.max(0, index - 2000), index).replaceAll('\n', '');
    const matches = Object.entries(kinds).filter(([, pattern]) => pattern.test(before)).map(([kind]) => kind);
    if (matches.length !== 1) throw unsupported(`unexpected PerformedWork mark after "${before.slice(-60)}"`);
    found.push(matches[0]!);
    if (matches[0] === FIRST_RENDER) {
      // `e` is what the component returned. An object with a render method is an old-style factory component,
      // which React goes on to render as a class: that has its own mark, so it is not counted here as well.
      return `("object"===typeof e&&null!==e&&"function"===typeof e.render&&void 0===e.$$typeof?${mark}:${marker}(${mark}))`;
    }
    return matches[0]! in REACT_18.counted ? `${marker}(${mark})` : mark;
  });
  for (const kind of Object.keys(kinds)) {
    const marks = found.filter((k) => k === kind).length;
    if (marks !== 1) throw unsupported(`expected one PerformedWork mark for a ${kind}, found ${marks}`);
  }
  const loops = REACT_18.renderPhase.map((pattern) => [...text.matchAll(pattern)]);
  // Both loops must run the same function on the same variable, or they are not React's two work loops.
  const [sync, concurrent] = loops.map((m) => (m.length === 1 ? m[0] : undefined));
  if (!sync || !concurrent || sync[2] !== concurrent[2] || sync[3] !== concurrent[3]) throw unsupported('expected one pair of work loops');
  text = rename(text, sync[1]!, renderPhase[0]);
  return rename(text, concurrent[1]!, renderPhase[1]);
}

/** The renderer's source with the marker calls and names in place. Throws if React is not laid out as expected. */
export function instrumentReact(source: string, nonce: string, major = 19): string {
  const names = instrumentNames(nonce);
  const text = major === 18 ? instrument18(source, names) : instrument19(source, names);
  return `${text}\nfunction ${names.marker}() {}\n`;
}

/** React's profiling renderer: react-dom.profiling.min.js in React 18, react-dom-profiling.profiling.js from 19. */
const PROFILING_RENDERER = /[\\/]react-dom(?:\.profiling\.min|-profiling\.profiling)\.js$/;
/** In React 18 `react-dom` itself is a whole renderer. (In 19 it is a small file with another name.) */
const REACT_18_MAIN = /[\\/]react-dom[\\/]cjs[\\/]react-dom\.production\.min\.js$/;

/**
 * Prepares React's renderer as esbuild loads it. `loaded` lists the profiling renderers in the bundle.
 * Latency needs nothing from inside React, so for that the renderer is left as it is.
 */
export function instrumentPlugin(nonce: string, loaded: string[], instrument: boolean): Plugin {
  return {
    name: 'provit-instrument-react',
    setup(build) {
      // An app that imports createPortal or flushSync from react-dom must get the renderer that is being measured.
      build.onLoad({ filter: REACT_18_MAIN }, () => ({ contents: "module.exports = require('./react-dom.profiling.min.js');", loader: 'js' }));
      build.onLoad({ filter: PROFILING_RENDERER }, async (args) => {
        loaded.push(args.path);
        try {
          const manifest = await readFile(path.join(path.dirname(args.path), '../package.json'), 'utf8');
          const { version } = JSON.parse(manifest) as { version: string };
          const major = Number.parseInt(version, 10);
          if (!(major >= 18)) throw new BenchError(`PROVIT needs React 18 or newer, this repository has react-dom ${version}`);
          const source = await readFile(args.path, 'utf8');
          return { contents: instrument ? instrumentReact(source, nonce, major) : source, loader: 'js' };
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

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSpec } from '../bench/spec.js';
import { runOnce, type ReactSpec } from '../bench/index.js';
import { git, readFileAtRef, repoRoot, resolveCommit, withDetachedWorktree } from '../git/index.js';

export interface Candidate {
  rank: number;
  function: string;
  /** Relative to the repository root. */
  file: string;
  /** 1-based. */
  line: number;
  selfMs: number;
  /** Share of all non-idle sampled time. */
  selfPct: number;
  /** React scans only: how many times the component rendered in the measured part of the run. */
  renders?: number;
}

export interface ScanResult {
  specPath: string;
  baseRef: string;
  baseCommit: string;
  /** Total non-idle sampled time of the profiled run (import, warm-up and timed pass). */
  totalMs: number;
  candidates: Candidate[];
  command?: string;
}

interface CpuProfile {
  nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number } }[];
  samples: number[];
  timeDeltas: number[];
}

/** Benchmark specs committed on `ref`, so scan can suggest one. Read-only. */
export async function findSpecs(repoPath: string, ref = 'main'): Promise<string[]> {
  const repo = await repoRoot(repoPath);
  const commit = await resolveCommit(repo, ref);
  const out = await git(repo, ['ls-tree', '-r', '--name-only', '--end-of-options', commit]);
  // provit.bench.json, or provit.<name>.bench.json: a React app carries one spec per metric.
  return out.split('\n').filter((f) => /(^|\/)provit(\.[\w-]+)?\.bench\.json$/.test(f));
}

/**
 * Ranks the functions of the checkout by self time, from one CPU-profiled run of a benchmark spec.
 * Only files inside the checkout count; node: internals and node_modules are left out.
 */
export function rankProfile(profile: CpuProfile, root: string, top = 5): { totalMs: number; candidates: Candidate[] } {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
  const selfUs = new Map<number, number>();
  profile.samples.forEach((id, i) => selfUs.set(id, (selfUs.get(id) ?? 0) + Math.max(0, profile.timeDeltas[i] ?? 0)));

  let totalUs = 0;
  const byFunction = new Map<string, { function: string; file: string; line: number; us: number }>();
  for (const [id, us] of selfUs) {
    const frame = nodes.get(id)?.callFrame;
    if (!frame || frame.functionName === '(idle)') continue;
    totalUs += us;
    if (!frame.url.startsWith('file://')) continue;
    let file: string;
    try {
      file = path.relative(root, fileURLToPath(frame.url));
    } catch {
      continue; // e.g. a sourceURL with a host: not a file we can attribute
    }
    if (file.startsWith('..') || file.split(path.sep).includes('node_modules')) continue;
    const name = frame.functionName || '(anonymous)';
    const line = frame.lineNumber + 1;
    const key = `${name}|${file}|${line}`;
    const entry = byFunction.get(key) ?? { function: name, file: file.split(path.sep).join('/'), line, us: 0 };
    entry.us += us;
    byFunction.set(key, entry);
  }

  const candidates = [...byFunction.values()]
    .sort((a, b) => b.us - a.us)
    .slice(0, top)
    .map((e, i) => ({
      rank: i + 1,
      function: e.function,
      file: e.file,
      line: e.line,
      selfMs: e.us / 1000,
      selfPct: totalUs === 0 ? 0 : (e.us / totalUs) * 100,
    }));
  return { totalMs: totalUs / 1000, candidates };
}

export interface ScanOptions {
  repo: string;
  specPath: string;
  baseRef?: string;
  top?: number;
  command?: string;
}

/** provit_scan: read-only. Profiles one run of the spec on a clean checkout of the base commit. */
export async function scan(opts: ScanOptions): Promise<ScanResult> {
  const repo = await repoRoot(opts.repo);
  const baseRef = opts.baseRef ?? 'main';
  const baseCommit = await resolveCommit(repo, baseRef);
  const spec = parseSpec(await readFileAtRef(repo, baseCommit, opts.specPath));
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'provit-prof-'));
  try {
    const ranked = await withDetachedWorktree(repo, baseCommit, async (dir) => {
      if (spec.kind === 'react') return scanReact(dir, spec, opts.top ?? 5);
      await runOnce(dir, spec, {
        execArgv: ['--cpu-prof', '--cpu-prof-interval=100', `--cpu-prof-dir=${profileDir}`],
        waitForExit: true,
      });
      const file = (await readdir(profileDir)).find((f) => f.endsWith('.cpuprofile'));
      if (!file) throw new Error('the profiled run did not write a CPU profile');
      const profile = JSON.parse(await readFile(path.join(profileDir, file), 'utf8')) as CpuProfile;
      return rankProfile(profile, dir, opts.top ?? 5);
    });
    return { specPath: opts.specPath, baseRef, baseCommit, ...ranked, command: opts.command };
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
}

/** Uses the given spec, or the only benchmark spec committed on the base ref. */
export async function resolveSpec(repo: string, base: string, given?: string): Promise<string> {
  if (given) return given;
  const specs = await findSpecs(repo, base);
  if (specs.length === 0) throw new Error(`no provit.bench.json on ${base}; pass the spec path`);
  if (specs.length > 1) throw new Error(`several benchmark specs on ${base}; pass the spec path:\n  ${specs.join('\n  ')}`);
  return specs[0]!;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where in the bundled repository files a component is defined: by name, first match. Library components are not in `files`. */
async function locateComponent(dir: string, files: string[], name: string): Promise<{ file: string; line: number } | undefined> {
  const pattern = new RegExp(`\\b(?:function|class|const|let|var)\\s+${escapeRegExp(name)}\\b`);
  for (const file of files) {
    const text = await readFile(path.join(dir, file), 'utf8').catch(() => '');
    const index = text.split('\n').findIndex((line) => pattern.test(line));
    if (index !== -1) return { file: file.split(path.sep).join('/'), line: index + 1 };
  }
  return undefined;
}

/**
 * Ranks the components of a React app by their own render time over the measured part of one run,
 * from the Profiler, with how often each rendered as evidence. Components that are not defined in
 * the repository (libraries) are left out, as node_modules is for a Node scan.
 */
async function scanReact(dir: string, spec: ReactSpec, top: number): Promise<{ totalMs: number; candidates: Candidate[] }> {
  const run = await runOnce(dir, spec);
  const components = run.react?.components ?? {};
  const found: { name: string; file: string; line: number; selfMs: number; renders: number }[] = [];
  for (const [name, stat] of Object.entries(components)) {
    const where = await locateComponent(dir, run.react?.sourceFiles ?? [], name);
    if (where) found.push({ name, ...where, selfMs: stat.selfMs, renders: stat.renders });
  }
  const totalMs = found.reduce((sum, c) => sum + c.selfMs, 0);
  const candidates = found
    .sort((a, b) => b.selfMs - a.selfMs || b.renders - a.renders)
    .slice(0, top)
    .map((c, i) => ({
      rank: i + 1,
      function: c.name,
      file: c.file,
      line: c.line,
      selfMs: c.selfMs,
      selfPct: totalMs === 0 ? 0 : (c.selfMs / totalMs) * 100,
      renders: c.renders,
    }));
  return { totalMs, candidates };
}

import { createHash } from 'node:crypto';
import { assertRuns, probeBrowser, runBenchmark, parseSpec } from './bench/index.js';
import { summarise } from './compare/index.js';
import { captureEnvironment, loadWarning } from './env.js';
import type { Metric } from './metrics.js';
import { addWorktree, git, isCommitSha, readFileAtRef, repoRoot, resolveCommit, withDetachedWorktree, type FixWorktree } from './git/index.js';
import { loadRecord, newId, saveRecord } from './store.js';
import type { BaselineRecord } from './types.js';

export interface BaselineOptions {
  /** Any path inside the repository. */
  repo: string;
  /** Spec path relative to the repository root. */
  specPath: string;
  baseRef?: string;
  /** Overrides the spec's run count. Mostly for tests. */
  runs?: number;
  /** The exact command a person can run to reproduce this, recorded in the report. */
  command?: string;
  onRun?: (info: { run: number; of: number; value: number; metric: Metric }) => void;
}

/**
 * Measures the base branch. The spec is read from the base commit, and the code runs in a clean
 * checkout of that same commit, so neither the user's working tree nor a fix branch can influence it.
 */
export async function createBaseline(opts: BaselineOptions): Promise<BaselineRecord> {
  const repo = await repoRoot(opts.repo);
  const baseRef = opts.baseRef ?? 'main';
  const baseCommit = await resolveCommit(repo, baseRef);
  const specText = await readFileAtRef(repo, baseCommit, opts.specPath);
  const spec = parseSpec(specText);
  if (opts.runs !== undefined) spec.runs = assertRuns(opts.runs);

  const env = captureEnvironment({ browser: await probeBrowser(spec) });
  const result = await withDetachedWorktree(repo, baseCommit, (dir) =>
    runBenchmark(dir, spec, { onRun: opts.onRun }),
  );

  const warnings = [loadWarning(env)].filter((w): w is string => Boolean(w));
  const record: BaselineRecord = {
    id: newId('baseline'),
    createdAt: new Date().toISOString(),
    repo,
    baseRef,
    baseCommit,
    specPath: opts.specPath,
    specHash: createHash('sha256').update(specText).digest('hex'),
    spec,
    env,
    samples: result.samples,
    summary: summarise(result.samples),
    digests: result.digests,
    previews: result.previews,
    warnings,
    command: opts.command,
  };
  await saveRecord(repo, 'baseline', record);
  return record;
}

/**
 * Loads a stored baseline and re-derives the benchmark spec from the base commit rather than
 * trusting the copy in the record. Records are plain files in .git, so anything with write access
 * (including an agent making the fix) could edit them; the spec at a commit cannot be edited.
 * The measurements themselves (samples, digests) are still taken from the record as written.
 */
export async function loadBaseline(repo: string, id: string): Promise<BaselineRecord> {
  const record = await loadRecord<BaselineRecord>(repo, 'baseline', id);
  if (!isCommitSha(record.baseCommit)) throw new Error(`baseline ${id} has an invalid base commit`);
  // The base commit must still be on the base ref, and the base ref must not be a PROVIT fix branch:
  // otherwise a fix could commit an easier spec on its own branch and point the record at it.
  if (/^(refs\/heads\/)?provit\//.test(record.baseRef)) throw new Error(`baseline ${id} points at a PROVIT fix branch`);
  const tip = await resolveCommit(repo, record.baseRef);
  try {
    await git(repo, ['merge-base', '--is-ancestor', record.baseCommit, tip]);
  } catch {
    throw new Error(`baseline ${id} is out of date: ${record.baseCommit.slice(0, 10)} is no longer on ${record.baseRef}; take a new baseline`);
  }
  const specText = await readFileAtRef(repo, record.baseCommit, record.specPath);
  if (createHash('sha256').update(specText).digest('hex') !== record.specHash) {
    throw new Error(`baseline ${id} does not match the benchmark spec committed at ${record.baseCommit.slice(0, 10)}`);
  }
  const spec = parseSpec(specText);
  spec.runs = assertRuns(record.spec.runs);
  return { ...record, spec };
}

/** provit_worktree: a new branch in its own worktree, cut from the baseline's commit. */
export async function createFixWorktree(opts: { repo: string; baselineId: string }): Promise<FixWorktree> {
  const repo = await repoRoot(opts.repo);
  const baseline = await loadBaseline(repo, opts.baselineId);
  return addWorktree(repo, baseline.baseCommit, baseline.spec.name);
}

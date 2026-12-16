import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { runBenchmark } from './bench/index.js';
import { compareSamples } from './compare/index.js';
import { captureEnvironment, environmentMismatches, loadWarning } from './env.js';
import { checkEquivalence } from './equivalence.js';
import { loadBaseline } from './baseline.js';
import { assertWorktreeOf, currentBranch, diffFingerprint, diffSummary, ignoredFiles, repoRoot, REPORT_FILES, worktreeFingerprint } from './git/index.js';
import { newId, saveRecord } from './store.js';
import type { ComparisonRecord } from './types.js';

export class MeasureRefused extends Error {}

// lstat, not access: a dangling symlink named like a report file must count as existing.
const exists = (file: string) => lstat(file).then(() => true, () => false);

const STALE_AFTER_MS = 30 * 60 * 1000;

/** The baseline was taken in an earlier moment; machine conditions may have changed since. */
function staleWarning(createdAt: string): string | undefined {
  const age = Date.now() - Date.parse(createdAt);
  return age > STALE_AFTER_MS
    ? `baseline is ${Math.round(age / 60000)} minutes old; machine conditions may have changed since it was taken`
    : undefined;
}

export interface MeasureOptions {
  repo: string;
  baselineId: string;
  /** The fix worktree from createFixWorktree. */
  worktree: string;
  command?: string;
  onRun?: (info: { run: number; of: number; ms: number }) => void;
}

/**
 * Measures the fix against a stored baseline. The spec comes from the baseline record (which read
 * it from main), never from the worktree, so a fix cannot change its own test. Refuses to compare
 * if the machine, Node version or build mode differs from when the baseline was taken.
 */
export async function measureFix(opts: MeasureOptions): Promise<ComparisonRecord> {
  const repo = await repoRoot(opts.repo);
  const baseline = await loadBaseline(repo, opts.baselineId);
  const worktree = await realpath(opts.worktree);
  await assertWorktreeOf(repo, worktree, baseline.baseCommit);

  const env = captureEnvironment();
  const mismatches = environmentMismatches(baseline.env, env);
  if (mismatches.length > 0) {
    throw new MeasureRefused(`cannot compare with baseline ${baseline.id}: ${mismatches.join('; ')}`);
  }

  // The report is evidence about the fix, so it is left out of the diff. That is only safe if the
  // fix cannot hide data in those files and load it while being measured.
  for (const file of REPORT_FILES) {
    if (await exists(path.join(worktree, file))) {
      throw new MeasureRefused(
        `${file} already exists in the worktree; one fix per branch, so start a new worktree to measure again`,
      );
    }
  }

  const diff = await diffSummary(worktree, baseline.baseCommit);
  const diffHash = await diffFingerprint(worktree, baseline.baseCommit);
  const ignored = await ignoredFiles(worktree);
  if (ignored.length > 0) {
    // Git-ignored files are not in the diff or the fingerprint but still change what runs.
    throw new MeasureRefused(
      `the fix worktree contains git-ignored files that are not part of the diff: ${ignored.slice(0, 5).join(', ')}`,
    );
  }
  if (diff.files.length === 0) throw new MeasureRefused('the worktree has no changes to measure');

  const before = await worktreeFingerprint(worktree);
  const after = await runBenchmark(worktree, baseline.spec, { onRun: opts.onRun });
  if ((await worktreeFingerprint(worktree)) !== before) {
    // A run that leaves files behind can hand a cache to the next run, which defeats fresh-process-per-run.
    throw new MeasureRefused('the benchmark created or changed files in the worktree; results are not trustworthy');
  }
  const stats = compareSamples(baseline.samples, after.samples, 'time');
  const equivalence = checkEquivalence(baseline, after);

  const record: ComparisonRecord = {
    id: newId('comparison'),
    createdAt: new Date().toISOString(),
    baselineId: baseline.id,
    baseCommit: baseline.baseCommit,
    specPath: baseline.specPath,
    specName: baseline.spec.name,
    worktree,
    branch: await currentBranch(worktree),
    metric: baseline.spec.metric,
    stats,
    verdict: stats.verdict,
    beforeSamples: baseline.samples,
    afterSamples: after.samples,
    equivalence,
    accepted: stats.verdict === 'improved' && equivalence.equivalent,
    diff,
    diffHash,
    env,
    baselineEnv: baseline.env,
    warnings: [
      ...baseline.warnings,
      loadWarning(env),
      staleWarning(baseline.createdAt),
    ].filter((w): w is string => Boolean(w)),
    baselineCommand: baseline.command,
    command: opts.command,
  };
  await saveRecord(repo, 'comparison', record);
  return record;
}

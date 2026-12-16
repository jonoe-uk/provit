import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { compareSamples, median } from './compare/index.js';
import { captureEnvironment, environmentMismatches, loadWarning } from './env.js';
import { probeBrowser, runInterleaved } from './bench/index.js';
import { bundlingChanges } from './bench/react-config.js';
import { formatMetric, metricKind, type Metric } from './metrics.js';
import { checkEquivalence } from './equivalence.js';
import { loadBaseline } from './baseline.js';
import { assertWorktreeOf, currentBranch, gitCommonDir, diffFingerprint, diffSummary, ignoredFiles, repoRoot, REPORT_FILES, withDetachedWorktree, worktreeFingerprint } from './git/index.js';
import { newId, saveRecord } from './store.js';
import type { ComparisonRecord } from './types.js';

export class MeasureRefused extends Error {}

// lstat, not access: a dangling symlink named like a report file must count as existing.
const exists = (file: string) => lstat(file).then(() => true, () => false);

const DRIFT_WARN = 0.1;

/** The comparison uses fresh runs of main, so a drifted baseline is worth saying, not worth failing on. */
function driftWarning(metric: Metric, baselineMedian: number, freshMedian: number): string | undefined {
  const drift = (freshMedian - baselineMedian) / baselineMedian;
  if (!(Math.abs(drift) > DRIFT_WARN)) return undefined;
  const change = Number.isFinite(drift) ? ` (${drift > 0 ? '+' : ''}${(drift * 100).toFixed(0)}%)` : '';
  return (
    `main now measures ${formatMetric(metric, freshMedian)} against ${formatMetric(metric, baselineMedian)} when the baseline was taken${change}: ` +
    'conditions changed. The comparison uses the fresh, interleaved runs of main.'
  );
}

export interface MeasureOptions {
  repo: string;
  baselineId: string;
  /** The fix worktree from createFixWorktree. */
  worktree: string;
  command?: string;
  onRun?: (info: { side: 'base' | 'fix'; run: number; of: number; value: number; metric: Metric }) => void;
}

/**
 * Measures the fix against a stored baseline. The spec comes from the baseline record (which read
 * it from main), never from the worktree, so a fix cannot change its own test. Refuses to compare
 * if the machine, Node version or build mode differs from when the baseline was taken.
 *
 * Main is measured again here, alternating run by run with the fix in the same session, so drift
 * since the baseline (load, thermal throttling) affects both sides alike. The stored baseline
 * supplies the spec, the environment and the expected outputs, and a drift check.
 */
export async function measureFix(opts: MeasureOptions): Promise<ComparisonRecord> {
  const repo = await repoRoot(opts.repo);
  const baseline = await loadBaseline(repo, opts.baselineId);
  const worktree = await realpath(opts.worktree);
  await assertWorktreeOf(repo, worktree, baseline.baseCommit);

  const env = captureEnvironment({ browser: await probeBrowser(baseline.spec) });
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
  if (baseline.spec.kind === 'react') {
    const steering = await bundlingChanges(worktree, baseline.baseCommit);
    if (steering.length > 0) {
      throw new MeasureRefused(
        `the fix changes how the component is bundled, so the two sides would not be built alike: ${steering.slice(0, 5).join(', ')}. ` +
          'Make that change on the base branch first, then take a new baseline',
      );
    }
  }

  // Node resolves bare imports by walking up from the importing file, so a node_modules planted in
  // PROVIT's own folders could slow one side only. None may exist, before or during the runs.
  const planted = async () => {
    const common = await gitCommonDir(repo);
    return [path.join(common, 'provit', 'tmp'), path.join(common, 'provit', 'worktrees'), path.join(common, 'provit'), common]
      .map((dir) => path.join(dir, 'node_modules'));
  };
  const assertNoPlanted = async () => {
    for (const dir of await planted()) {
      if (await exists(dir)) throw new MeasureRefused(`${dir} exists; a node_modules inside PROVIT's folders could change what one side imports`);
    }
  };
  await assertNoPlanted();

  const before = await worktreeFingerprint(worktree);
  const { base, fix: after } = await withDetachedWorktree(repo, baseline.baseCommit, async (baseDir) => {
    const baseBefore = await worktreeFingerprint(baseDir);
    return runInterleaved(baseDir, worktree, baseline.spec, {
      onRun: opts.onRun,
      // Checked after every run. The fix's code executes next to main's checkout, so a run that edits
      // main to slow it down (or leaves a cache behind for the next run) has to be caught right away.
      afterRun: async () => {
        await assertNoPlanted();
        if ((await worktreeFingerprint(baseDir)) !== baseBefore) {
          throw new MeasureRefused('a benchmark run changed the checkout of main; the comparison is not trustworthy');
        }
        if ((await worktreeFingerprint(worktree)) !== before) {
          // A run that leaves files behind can hand a cache to the next run, which defeats fresh-process-per-run.
          throw new MeasureRefused('the benchmark created or changed files in the worktree; results are not trustworthy');
        }
      },
    });
  });
  // Main must still give the answers the baseline recorded, or the "expected outputs" cannot be trusted.
  if (checkEquivalence(baseline, base).equivalent === false) {
    throw new MeasureRefused('main no longer gives the outputs recorded in the baseline; take a new baseline');
  }
  const stats = compareSamples(base.samples, after.samples, metricKind(baseline.spec.metric));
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
    beforeSamples: base.samples,
    afterSamples: after.samples,
    baselineSamples: baseline.samples,
    equivalence,
    accepted: stats.verdict === 'improved' && equivalence.equivalent,
    diff,
    diffHash,
    env,
    baselineEnv: baseline.env,
    warnings: [
      ...baseline.warnings,
      loadWarning(env),
      driftWarning(baseline.spec.metric, baseline.summary.median, median(base.samples)),
    ].filter((w): w is string => Boolean(w)),
    baselineCommand: baseline.command,
    command: opts.command,
  };
  await saveRecord(repo, 'comparison', record);
  return record;
}

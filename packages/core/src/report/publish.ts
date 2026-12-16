import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import {
  assertWorktreeOf,
  diffFingerprint,
  git,
  ignoredFiles,
  isCommitSha,
  repoRoot,
  REPORT_FILES,
} from '../git/index.js';
import { loadRecord } from '../store.js';
import type { ComparisonRecord } from '../types.js';
import { headline, renderReport, renderReportJson } from './index.js';

export const REPORT_MD = REPORT_FILES[0];
export const REPORT_JSON = REPORT_FILES[1];

export type Trailers = Record<'Provit-Metric' | 'Provit-Result' | 'Provit-Equivalent' | 'Provit-Report', string>;

/** The evidence every PROVIT commit carries, so it shows in `git log` and CI can check it. */
export function trailersFor(c: ComparisonRecord): Trailers {
  return {
    'Provit-Metric': c.metric,
    'Provit-Result': c.verdict,
    'Provit-Equivalent': c.equivalence.equivalent ? 'yes' : 'no',
    'Provit-Report': REPORT_JSON,
  };
}

/** Writes a report file without following a symlink, so it can never land outside the worktree. */
async function writeReportFile(file: string, text: string): Promise<void> {
  const existing = await lstat(file).catch(() => undefined);
  if (existing && !existing.isFile()) throw new Error(`${path.basename(file)} in the worktree is not a regular file; refusing to write through it`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(file, flags, 0o644);
  try {
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
}

export interface PublishOptions {
  repo: string;
  comparisonId: string;
  verifierNote?: string;
}

export interface Published {
  markdownPath: string;
  jsonPath: string;
  /** The commit on the fix branch that holds the fix, the report and the trailers. */
  commit: string;
  committed: boolean;
  trailers: Trailers;
  comparison: ComparisonRecord;
}

/**
 * Writes provit-report.md and provit-report.json into the fix worktree and commits the fix with
 * the report and git trailers. Refuses if the code changed since it was measured, so a report can
 * never describe code it did not measure. Local only: it never pushes and never opens a PR.
 */
export async function publishReport(opts: PublishOptions): Promise<Published> {
  const repo = await repoRoot(opts.repo);
  const comparison = await loadRecord<ComparisonRecord>(repo, 'comparison', opts.comparisonId);
  if (!isCommitSha(comparison.baseCommit)) throw new Error(`comparison ${comparison.id} has an invalid base commit`);
  await assertWorktreeOf(repo, comparison.worktree, comparison.baseCommit);
  if ((await ignoredFiles(comparison.worktree)).length > 0) {
    throw new Error(`${comparison.branch} has git-ignored files that are not part of the measured diff; remove them and measure again`);
  }

  if ((await diffFingerprint(comparison.worktree, comparison.baseCommit)) !== comparison.diffHash) {
    throw new Error(
      `the code in ${comparison.branch} changed since comparison ${comparison.id} measured it; run measure again before reporting`,
    );
  }

  const markdownPath = path.join(comparison.worktree, REPORT_MD);
  const jsonPath = path.join(comparison.worktree, REPORT_JSON);
  const markdown = `${renderReport(comparison, { verifierNote: opts.verifierNote })}\n`;
  const jsonText = renderReportJson(comparison);
  await writeReportFile(markdownPath, markdown);
  await writeReportFile(jsonPath, jsonText);

  const trailers = trailersFor(comparison);
  await git(comparison.worktree, ['add', '-A']);
  // -f: a repo that git-ignores *.json must still get the evidence it is being told about.
  await git(comparison.worktree, ['add', '-f', '--', REPORT_MD, REPORT_JSON]);
  let committed = false;
  try {
    await git(comparison.worktree, ['diff', '--cached', '--quiet', 'HEAD']);
  } catch {
    const body =
      `Measured against baseline ${comparison.baselineId} on ${comparison.baseCommit.slice(0, 10)}: ` +
      `${comparison.stats.before.n} runs before, ${comparison.stats.after.n} after. See ${REPORT_MD}.`;
    const trailerBlock = Object.entries(trailers).map(([k, v]) => `${k}: ${v}`).join('\n');
    const before = (await git(comparison.worktree, ['rev-parse', 'HEAD'])).trim();
    // --no-verify: the repo's own hooks (lint-staged, formatters) must not rewrite measured code or the trailers.
    await git(comparison.worktree, ['commit', '-q', '--no-verify', '-m', `provit: ${headline(comparison)}`, '-m', body, '-m', trailerBlock]);
    committed = true;
    // post-commit hooks still run and can amend, so check what actually landed.
    const landed = await diffFingerprint(comparison.worktree, comparison.baseCommit, { committed: true });
    const landedTrailers = await readTrailers(comparison.worktree);
    const reportsIntact =
      (await git(comparison.worktree, ['show', `HEAD:${REPORT_MD}`])) === markdown &&
      (await git(comparison.worktree, ['show', `HEAD:${REPORT_JSON}`])) === jsonText;
    if (landed !== comparison.diffHash || !reportsIntact || Object.entries(trailers).some(([k, v]) => landedTrailers[k as keyof Trailers] !== v)) {
      // Back to exactly where the branch was before PROVIT committed, whether the hook amended or added commits.
      await git(comparison.worktree, ['reset', '-q', '--soft', before]);
      throw new Error(
        'a git hook changed the commit (code, report or trailers); the branch was reset to before the commit, ' +
          'so nothing unmeasured is committed. The hook\'s changes may remain in the worktree.',
      );
    }
  }
  const commit = (await git(comparison.worktree, ['rev-parse', 'HEAD'])).trim();
  return { markdownPath, jsonPath, commit, committed, trailers, comparison };
}

/** Reads the PROVIT trailers back from a commit, for tests and CI. */
export async function readTrailers(cwd: string, ref = 'HEAD'): Promise<Partial<Trailers>> {
  const out = await git(cwd, ['log', '-1', '--format=%(trailers:only,unfold)', '--end-of-options', ref]);
  const trailers: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const m = /^(Provit-[A-Za-z]+):\s*(.*)$/.exec(line);
    if (m) trailers[m[1]!] = m[2]!;
  }
  return trailers;
}

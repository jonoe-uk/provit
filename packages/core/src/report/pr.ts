import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertWorktreeOf, currentBranch, diffFingerprint, git, repoRoot } from '../git/index.js';
import { loadRecord } from '../store.js';
import type { BaselineRecord, ComparisonRecord } from '../types.js';
import { headline, renderReport, renderReportJson } from './index.js';
import { REPORT_JSON, REPORT_MD } from './publish.js';
import { verifyReportInGit } from './verify.js';

const execFileAsync = promisify(execFile);
const NETWORK_TIMEOUT_MS = 120_000;

export interface PullRequestOptions {
  repo: string;
  comparisonId: string;
  /** Git remote to push the fix branch to. */
  remote?: string;
  /** The GitHub CLI binary. PROVIT uses the user's existing `gh` login and never handles a token. */
  gh?: string;
  draft?: boolean;
}

export interface PullRequest {
  url: string;
  branch: string;
  remote: string;
  base: string;
  /** The exact commit that was pushed. */
  commit: string;
}

const REMOTE = /^[A-Za-z0-9_][\w.-]*$/;
const BRANCH = /^provit\/[a-z0-9-]+$/;
const BASE = /^[A-Za-z0-9_][\w./-]*$/;

/**
 * Pushes the fix branch and opens a pull request whose description is the proof report.
 * Outward-facing, so it only runs on an explicit call, never as a side effect of measuring or
 * reporting, and only for a fix that earned it. Everything that leaves the machine is tied back to
 * the stored measurement record, not to files an agent could have edited since:
 *
 *   - the record says accepted;
 *   - the fix branch is checked out and its HEAD is the commit that gets pushed (by SHA);
 *   - the code in that commit is exactly the diff that was measured (record's diffHash);
 *   - the committed report files are exactly what the record renders to, and the PR body is the
 *     committed copy, not whatever is in the working directory now.
 */
export async function openPullRequest(opts: PullRequestOptions): Promise<PullRequest> {
  const repo = await repoRoot(opts.repo);
  const comparison = await loadRecord<ComparisonRecord>(repo, 'comparison', opts.comparisonId);
  if (!comparison.accepted) {
    throw new Error(`comparison ${comparison.id} is not an accepted fix (verdict ${comparison.verdict}, outputs ${comparison.equivalence.equivalent ? 'matched' : 'differ'}); no proof, no PR`);
  }
  const worktree = comparison.worktree;
  await assertWorktreeOf(repo, worktree, comparison.baseCommit);

  const remote = opts.remote ?? 'origin';
  const baseline = await loadRecord<BaselineRecord>(repo, 'baseline', comparison.baselineId);
  const base = baseline.baseRef.replace(/^refs\/heads\//, '');
  if (!REMOTE.test(remote)) throw new Error(`invalid remote name: ${remote}`);
  if (!BRANCH.test(comparison.branch)) throw new Error(`refusing to push unexpected branch name: ${comparison.branch}`);
  if (!BASE.test(base) || base.startsWith('provit/')) throw new Error(`refusing to open a PR against ${base}`);

  // What gets pushed is a commit, named by SHA. The branch must be the one checked out, so the
  // commit that was verified below is the commit the branch name points at.
  if ((await currentBranch(worktree)) !== comparison.branch) {
    throw new Error(`the worktree is not on ${comparison.branch} (it may be detached or on another branch); no PR`);
  }
  const commit = (await git(worktree, ['rev-parse', '--verify', 'HEAD'])).trim();

  const verification = await verifyReportInGit(path.join(worktree, REPORT_JSON));
  if (!verification.ok) {
    throw new Error(`the report does not check out against git, so no PR:\n  ${verification.problems.join('\n  ')}\nRun report first.`);
  }
  if ((await diffFingerprint(worktree, comparison.baseCommit, { committed: true, ref: commit })) !== comparison.diffHash) {
    throw new Error('the code on the branch is not the code that was measured (comparison record); no PR. Measure it again.');
  }
  const wantMd = `${renderReport(comparison)}\n`;
  const wantJson = renderReportJson(comparison);
  const [haveMd, haveJson] = await Promise.all([
    git(worktree, ['show', `${commit}:${REPORT_MD}`]).catch(() => ''),
    git(worktree, ['show', `${commit}:${REPORT_JSON}`]).catch(() => ''),
  ]);
  if (haveMd !== wantMd || haveJson !== wantJson) {
    throw new Error('the committed report files are not what the measurement record renders to; no PR. Run report on a fresh worktree.');
  }

  await git(worktree, ['remote', 'get-url', remote]).catch(() => {
    throw new Error(`no git remote named "${remote}"; add one or pass another remote`);
  });
  // Everything above looked at this commit; make sure the branch has not moved since.
  if ((await git(worktree, ['rev-parse', '--verify', 'HEAD'])).trim() !== commit) {
    throw new Error('the branch moved while it was being checked; nothing was pushed. Run it again.');
  }
  await git(worktree, ['push', remote, `${commit}:refs/heads/${comparison.branch}`], { timeoutMs: NETWORK_TIMEOUT_MS });

  // The body is the committed copy, written fresh: never a file in the working directory, which could be a symlink.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'provit-pr-'));
  try {
    const bodyFile = path.join(dir, 'body.md');
    await writeFile(bodyFile, haveMd, { flag: 'wx' });
    const args = [
      'pr', 'create',
      '--head', comparison.branch,
      '--base', base,
      '--title', `provit: ${headline(comparison)}`,
      '--body-file', bodyFile,
      ...(opts.draft ? ['--draft'] : []),
    ];
    const { stdout } = await execFileAsync(opts.gh ?? 'gh', args, {
      cwd: worktree,
      timeout: NETWORK_TIMEOUT_MS,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    const url = stdout.trim().split('\n').pop() ?? '';
    return { url, branch: comparison.branch, remote, base, commit };
  } catch (err) {
    const e = err as { stderr?: string; code?: string; message: string };
    if (e.code === 'ENOENT') throw new Error('the GitHub CLI (gh) is not installed or not on PATH; the branch was pushed, open the PR by hand');
    throw new Error(`gh pr create failed (the branch was pushed): ${e.stderr?.trim() || e.message}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

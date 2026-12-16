import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertInside } from '../bench/spec.js';

const execFileAsync = promisify(execFile);

export class GitError extends Error {}

/** Runs git without a shell, so no argument is ever interpreted by one. */
export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 64 * 2 ** 20,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new GitError(`git ${args.join(' ')} failed: ${e.stderr?.trim() || e.message}`);
  }
}

export async function repoRoot(cwd: string): Promise<string> {
  return realpath((await git(cwd, ['rev-parse', '--show-toplevel'])).trim());
}

/** The shared .git directory. PROVIT keeps its worktrees and records here, out of the user's tree. */
export async function gitCommonDir(cwd: string): Promise<string> {
  return realpath((await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
}

export async function resolveCommit(repo: string, ref: string): Promise<string> {
  return (await git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
}

/** File contents as committed at `ref`, never from the working tree. */
export async function readFileAtRef(repo: string, ref: string, relPath: string): Promise<string> {
  const safe = assertInside(relPath);
  return git(repo, ['show', '--end-of-options', `${ref}:${safe}`]);
}

export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'fix';
}

export interface FixWorktree {
  path: string;
  branch: string;
}

/** A new branch `provit/<name>-<id>` in its own worktree, cut from `baseCommit`. */
export async function addWorktree(repo: string, baseCommit: string, name: string): Promise<FixWorktree> {
  const id = `${slugify(name)}-${randomBytes(2).toString('hex')}`;
  const branch = `provit/${id}`;
  const wtPath = path.join(await gitCommonDir(repo), 'provit', 'worktrees', id);
  await mkdir(path.dirname(wtPath), { recursive: true });
  await git(repo, ['worktree', 'add', '-b', branch, wtPath, baseCommit]);
  return { path: await realpath(wtPath), branch };
}

/** A throwaway checkout of one commit, so a baseline never measures the user's dirty working tree. */
export async function withDetachedWorktree<T>(repo: string, commit: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = path.join(await gitCommonDir(repo), 'provit', 'tmp', randomBytes(4).toString('hex'));
  await mkdir(path.dirname(dir), { recursive: true });
  await git(repo, ['worktree', 'add', '--detach', dir, commit]);
  try {
    return await fn(await realpath(dir));
  } finally {
    await git(repo, ['worktree', 'remove', '--force', dir]).catch(() => git(repo, ['worktree', 'prune']));
  }
}

export interface DiffSummary {
  files: { path: string; added: number; removed: number }[];
  added: number;
  removed: number;
}

/** Everything the fix changed relative to the base commit, committed or not. Stages files in the PROVIT worktree only. */
export async function diffSummary(worktree: string, baseCommit: string): Promise<DiffSummary> {
  await git(worktree, ['add', '-A']);
  const out = await git(worktree, ['diff', '--cached', '--numstat', baseCommit]);
  const files = out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [a = '0', r = '0', ...rest] = line.split('\t');
      return { path: rest.join('\t'), added: Number(a) || 0, removed: Number(r) || 0 };
    });
  return {
    files,
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0),
  };
}

export async function currentBranch(worktree: string): Promise<string> {
  return (await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
}

export function isCommitSha(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

/**
 * Throws unless `worktree` is one PROVIT created for `repo` (under .git/provit/worktrees) and its
 * HEAD descends from `baseCommit`. This is what stops a caller from passing the user's own checkout,
 * which measureFix would otherwise measure and stage files in.
 */
export async function assertWorktreeOf(repo: string, worktree: string, baseCommit: string): Promise<void> {
  const common = await gitCommonDir(repo);
  const real = await realpath(worktree);
  if (!real.startsWith(path.join(common, 'provit', 'worktrees') + path.sep)) {
    throw new GitError(`${worktree} is not a PROVIT fix worktree; create one with createFixWorktree`);
  }
  if (common !== (await gitCommonDir(real))) throw new GitError(`${worktree} is not a worktree of ${repo}`);
  // It must be the top of a registered worktree: not a subdirectory, and not a folder whose .git file
  // points at the main repository's own git dir.
  const top = await realpath((await git(real, ['rev-parse', '--show-toplevel'])).trim());
  const gitDir = (await git(real, ['rev-parse', '--absolute-git-dir'])).trim();
  if (top !== real || !(await realpath(gitDir)).startsWith(path.join(common, 'worktrees') + path.sep)) {
    throw new GitError(`${worktree} is not the root of a PROVIT fix worktree`);
  }
  if (!isCommitSha(baseCommit)) throw new GitError(`invalid base commit: ${baseCommit}`);
  try {
    await git(real, ['merge-base', '--is-ancestor', baseCommit, 'HEAD']);
  } catch {
    throw new GitError(`${worktree} is not based on baseline commit ${baseCommit.slice(0, 10)}`);
  }
}

/** Everything git can see in the worktree, ignored files included. Used to catch a run that writes files. */
export async function worktreeFingerprint(worktree: string): Promise<string> {
  return git(worktree, ['status', '--porcelain', '--ignored', '--untracked-files=all']);
}

/** Untracked files that git ignores. They are not in the diff but can still change what code runs. */
export async function ignoredFiles(worktree: string): Promise<string[]> {
  const out = await git(worktree, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory']);
  return out.split('\n').filter(Boolean);
}

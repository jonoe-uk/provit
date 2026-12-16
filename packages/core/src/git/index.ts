import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, realpath, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertInside } from '../bench/spec.js';

const execFileAsync = promisify(execFile);

export class GitError extends Error {}

/**
 * Variables that point git at a different repository, index or object store. When PROVIT runs
 * from inside a git hook these are set to the user's own repo, and `git add -A` in a fix worktree
 * would then write the user's index.
 */
const REDIRECTING_GIT_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CONFIG_PARAMETERS', // set by `git -c key=value ...`, which can carry core.worktree, diff.* and more
  'GIT_CONFIG_COUNT',
];

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of REDIRECTING_GIT_ENV) delete env[key];
  for (const key of Object.keys(env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete env[key];
  return env;
}

/** Runs git without a shell, so no argument is ever interpreted by one. */
export async function git(cwd: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: opts.timeoutMs,
      maxBuffer: 64 * 2 ** 20,
      env: { ...cleanGitEnv(), GIT_TERMINAL_PROMPT: '0' },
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
  await sweepStaleTmp(path.dirname(dir), repo);
  await git(repo, ['worktree', 'add', '--detach', dir, commit]);
  // The sweep judges a checkout by its mtime, so keep a live one fresh: a long run is not stale.
  const heartbeat = setInterval(() => void utimes(dir, new Date(), new Date()).catch(() => undefined), 60_000);
  heartbeat.unref();
  try {
    return await fn(await realpath(dir));
  } finally {
    clearInterval(heartbeat);
    await git(repo, ['worktree', 'remove', '--force', dir]).catch(() => git(repo, ['worktree', 'prune']));
  }
}

/** The report PROVIT writes is evidence about the fix, not part of it. */
export const REPORT_FILES = ['provit-report.md', 'provit-report.json'] as const;
const EXCLUDE_REPORT = ['--', '.', ...REPORT_FILES.map((f) => `:(exclude)${f}`)];
/** The fix can edit .gitattributes, so never let a diff or textconv driver rewrite what we hash. */
const PLAIN_DIFF = ['--no-ext-diff', '--no-textconv'];

const STALE_TMP_MS = 60 * 60 * 1000;

/** A Ctrl-C mid-run leaves a detached checkout behind; remove ones too old to belong to a live run. */
async function sweepStaleTmp(tmpRoot: string, repo: string): Promise<void> {
  let removed = false;
  for (const name of await readdir(tmpRoot).catch(() => [])) {
    const dir = path.join(tmpRoot, name);
    const info = await stat(dir).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > STALE_TMP_MS) {
      await rm(dir, { recursive: true, force: true });
      removed = true;
    }
  }
  if (removed) await git(repo, ['worktree', 'prune']).catch(() => undefined);
}

export interface DiffSummary {
  files: { path: string; added: number; removed: number }[];
  added: number;
  removed: number;
}

/** Everything the fix changed relative to the base commit, committed or not. Stages files in the PROVIT worktree only. */
export async function diffSummary(worktree: string, baseCommit: string): Promise<DiffSummary> {
  await git(worktree, ['add', '-A']);
  const out = await git(worktree, ['diff', '--cached', ...PLAIN_DIFF, '--numstat', baseCommit, ...EXCLUDE_REPORT]);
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

/**
 * sha256 of the full change against the base commit, report files excluded. Taken when a fix is
 * measured and checked again before the report is committed, so a report can only describe the
 * exact code that was measured.
 */
export async function diffFingerprint(
  worktree: string,
  baseCommit: string,
  opts: { committed?: boolean; ref?: string } = {},
): Promise<string> {
  let patch: string;
  if (opts.committed) {
    // What is actually in HEAD, regardless of the index. Used to check a commit hooks may have changed.
    patch = await git(worktree, ['diff', ...PLAIN_DIFF, '--binary', baseCommit, opts.ref ?? 'HEAD', ...EXCLUDE_REPORT]);
  } else {
    await git(worktree, ['add', '-A']);
    patch = await git(worktree, ['diff', '--cached', ...PLAIN_DIFF, '--binary', baseCommit, ...EXCLUDE_REPORT]);
  }
  return createHash('sha256').update(patch).digest('hex');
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

import { execFileSync } from 'node:child_process';
import { appendFile, cp, mkdtemp, realpath, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '../../..');
export const FIXTURES = path.join(here, 'fixtures');
export const FIB_SPEC = 'examples/node-fib/provit.bench.json';
export const FIB_FILE = 'examples/node-fib/src/fib.js';

/**
 * A throwaway git repo holding a copy of one example (node-fib by default), committed on `main`.
 * A React example needs its dependencies: the repository's node_modules is linked in at the root
 * (git-excluded), which is also how a real checkout's worktrees find theirs by walking up.
 */
export async function makeScratchRepo(example = 'node-fib'): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'provit-scratch-')));
  await cp(path.join(REPO_ROOT, 'examples', example), path.join(dir, 'examples', example), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'PROVIT test');
  git('config', 'user.email', 'test@provit.invalid');
  git('add', '-A');
  git('commit', '-q', '-m', 'Initial commit');
  if (example.startsWith('react')) await linkNodeModules(dir);
  return dir;
}

/** Makes the repository's node_modules resolvable from `dir`, without it showing up in git status. */
export async function linkNodeModules(dir: string): Promise<void> {
  await symlink(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  await appendFile(path.join(dir, '.git/info/exclude'), '/node_modules\n');
}

export const REACT_SPEC = (metric: 'render-count' | 'render-time' | 'interaction-latency') =>
  `examples/react-list/provit.${metric}.bench.json`;
export const REACT_FILE = 'examples/react-list/src/App.jsx';

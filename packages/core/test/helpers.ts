import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '../../..');
export const FIXTURES = path.join(here, 'fixtures');
export const FIB_SPEC = 'examples/node-fib/provit.bench.json';
export const FIB_FILE = 'examples/node-fib/src/fib.js';

/** A throwaway git repo holding a copy of the node-fib example, committed on `main`. */
export async function makeScratchRepo(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'provit-scratch-')));
  await cp(path.join(REPO_ROOT, 'examples/node-fib'), path.join(dir, 'examples/node-fib'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'PROVIT test');
  git('config', 'user.email', 'test@provit.invalid');
  git('add', '-A');
  git('commit', '-q', '-m', 'Initial commit');
  return dir;
}

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { git, readFileAtRef } from '../git/index.js';

/**
 * The component is bundled from the checkout, so files that steer the bundler (which file an import
 * means, how JSX compiles) could make the fix side build differently from main without touching the
 * component. A fix may not change them. Returns a reason for each change that is not allowed.
 */

/** package.json fields the bundler does not read. Anything else that changes is refused. */
const HARMLESS_FIELDS = [
  'version', 'description', 'keywords', 'homepage', 'bugs', 'license', 'author', 'contributors', 'funding', 'repository', 'private',
  'scripts', 'engines', 'packageManager', 'dependencies', 'devDependencies', 'peerDependencies', 'peerDependenciesMeta', 'optionalDependencies',
];

// The bundler matches names without regard to case where the file system does (macOS, Windows), so this does too.
const baseName = (file: string) => path.posix.basename(file).toLowerCase();
const isTsconfig = (file: string) => /^(ts|js)config.*\.json$/.test(baseName(file));

async function bundlerFields(read: () => Promise<string>): Promise<string> {
  let text: string;
  try {
    text = await read();
  } catch {
    return 'absent'; // adding or removing one counts as a change: the nearest package.json governs a folder
  }
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    return JSON.stringify(Object.entries(json).filter(([key]) => !HARMLESS_FIELDS.includes(key)).sort(([a], [b]) => (a < b ? -1 : 1)));
  } catch {
    return `unparsable:${text}`;
  }
}

/** Every file a tsconfig in the repository extends, in lower case: paths for relative ones, base names for packages. */
async function extendedConfigs(worktree: string, tracked: string[]): Promise<{ paths: Set<string>; names: Set<string> }> {
  const paths = new Set<string>();
  const names = new Set<string>();
  const queue = tracked.filter(isTsconfig);
  const add = (matches: (file: string) => boolean) => queue.push(...tracked.filter(matches));
  const seen = new Set<string>();
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const text = await readFile(path.join(worktree, file), 'utf8').catch(() => '');
    // tsconfig files allow comments and trailing commas, so this reads the field without a JSON parser.
    for (const [, value = ''] of text.matchAll(/"extends"\s*:\s*("[^"]*"|\[[^\]]*\])/g)) {
      for (const [, target = ''] of value.matchAll(/"([^"]*)"/g)) {
        if (!target.startsWith('.')) {
          const name = baseName(target);
          names.add(name).add(`${name}.json`);
          add((f) => [name, `${name}.json`].includes(baseName(f))); // it may be a workspace package that extends further
          continue;
        }
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target)).toLowerCase();
        for (const candidate of [resolved, `${resolved}.json`]) {
          paths.add(candidate);
          add((f) => f.toLowerCase() === candidate);
        }
      }
    }
  }
  return { paths, names };
}

export async function bundlingChanges(worktree: string, baseCommit: string): Promise<string[]> {
  await git(worktree, ['add', '-A']);
  const list = async (args: string[]) => (await git(worktree, args)).split('\0').filter(Boolean);
  const changed = await list(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', baseCommit]);
  const extended = await extendedConfigs(worktree, await list(['ls-files', '-z']));

  const reasons: string[] = [];
  for (const file of changed) {
    const name = baseName(file);
    if (file.toLowerCase().split('/').includes('node_modules')) reasons.push(`${file} (an installed dependency)`);
    else if (isTsconfig(file) || extended.paths.has(file.toLowerCase()) || extended.names.has(name)) reasons.push(`${file} (compiler configuration)`);
    else if (/^\.pnp\./.test(name)) reasons.push(`${file} (dependency resolution)`);
    else if (name === 'package.json') {
      const before = await bundlerFields(() => readFileAtRef(worktree, baseCommit, file));
      const after = await bundlerFields(() => readFile(path.join(worktree, file), 'utf8'));
      if (before !== after) reasons.push(`${file} (fields that change how imports resolve)`);
    }
  }
  return reasons;
}

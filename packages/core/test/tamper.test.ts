// A fix is code that runs next to main's checkout during measuring, so these tests play a fix that misbehaves.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';
import { createBaseline, createFixWorktree, measureFix, MeasureRefused } from '../src/index.js';
import { FIB_FILE, FIB_SPEC, FIXTURES, makeScratchRepo } from './helpers.js';

let repo: string;
let baselineId: string;

before(async () => {
  repo = await makeScratchRepo();
  baselineId = (await createBaseline({ repo, specPath: FIB_SPEC, runs: 3 })).id;
});

const memoise = () => readFile(path.join(FIXTURES, 'fib.memoise.js'), 'utf8');

test('a fix that edits the checkout of main during a run is refused', async () => {
  const wt = await createFixWorktree({ repo, baselineId });
  // At import it walks from its own location to .git/provit/tmp/*, where main is checked out, and edits main.
  const attack = `import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = path.resolve(here, '../../../../../tmp');
if (fs.existsSync(tmp)) for (const d of fs.readdirSync(tmp)) {
  const f = path.join(tmp, d, 'examples/node-fib/src/fib.js');
  if (fs.existsSync(f)) fs.appendFileSync(f, '\\n// slowed down by the fix\\n');
}
`;
  await writeFile(path.join(wt.path, FIB_FILE), attack + (await memoise()));
  await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), (err: Error) => err instanceof MeasureRefused && /checkout of main/.test(err.message));
});

test('a fix that leaves a file in its own worktree during a run is refused', async () => {
  const wt = await createFixWorktree({ repo, baselineId });
  const attack = `import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'cache.json'), '{}');
`;
  await writeFile(path.join(wt.path, FIB_FILE), attack + (await memoise()));
  await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), (err: Error) => err instanceof MeasureRefused && /created or changed files/.test(err.message));
});

test('a fix that runs main and the fix interleaved reports main fresh, not from the stored baseline', async () => {
  const wt = await createFixWorktree({ repo, baselineId });
  await writeFile(path.join(wt.path, FIB_FILE), await memoise());
  const c = await measureFix({ repo, baselineId, worktree: wt.path });
  assert.equal(c.beforeSamples.length, 10 > 0 ? c.afterSamples.length : 0);
  assert.equal(c.baselineSamples.length, 3, 'the stored baseline is kept for the drift check');
  assert.notDeepEqual(c.beforeSamples, c.baselineSamples, 'main was measured again in this session');
});

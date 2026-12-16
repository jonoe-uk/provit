// Day 1 demo: the whole loop on the node-fib example, in a scratch git repo so nothing here is touched.
//   npm run day1
import { copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createBaseline, createFixWorktree, measureFix, publishReport } from '../packages/core/src/index.js';
import { FIB_FILE, FIB_SPEC, FIXTURES, makeScratchRepo } from '../packages/core/test/helpers.js';

const command = 'npm run day1';
const tick = (phase: string) => (i: { run: number; of: number; value: number }) =>
  console.log(`  ${phase} ${String(i.run).padStart(2)}/${i.of}  ${i.value.toFixed(1)} ms`);

const repo = await makeScratchRepo();
console.log(`scratch repo: ${repo}\n`);

console.log('1. baseline on main');
const baseline = await createBaseline({ repo, specPath: FIB_SPEC, command, onRun: tick('before') });
console.log(`   ${baseline.id}  median ${baseline.summary.median.toFixed(1)} ms\n`);

console.log('2. worktree');
const wt = await createFixWorktree({ repo, baselineId: baseline.id });
console.log(`   ${wt.branch}\n   ${wt.path}\n`);

console.log('3. fix (memoise fib; a host agent does this step in real use)');
await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));

console.log('\n4. measure');
const cmp = await measureFix({ repo, baselineId: baseline.id, worktree: wt.path, command, onRun: tick('after ') });

console.log('\n5. report\n');
const published = await publishReport({ repo, comparisonId: cmp.id });
console.log(await readFile(published.markdownPath, 'utf8'));
console.log(`committed ${published.commit.slice(0, 7)} on ${wt.branch} with trailers:`);
for (const [k, v] of Object.entries(published.trailers)) console.log(`  ${k}: ${v}`);
console.log(`\nworktree: ${wt.path}`);
process.exitCode = cmp.accepted ? 0 : 1;

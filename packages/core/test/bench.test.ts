// The runner is the part a fix could try to game, so these tests play the fix.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { assertRuns, parseSpec, runBenchmark, type BenchSpec } from '../src/bench/index.js';
import { digest } from '../src/bench/canonical.mjs';

let root: string;

before(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'provit-bench-')));
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  await mkdir(path.join(root, 'src'));
});

async function target(name: string, source: string, inputs: unknown[][] = [[3, 1, 2]]): Promise<BenchSpec> {
  await writeFile(path.join(root, 'src', `${name}.js`), source);
  return parseSpec(JSON.stringify({ name, target: { module: `src/${name}.js`, export: 'f' }, inputs, runs: 3 }));
}

test('work done at module import time is counted, not hidden before the clock starts', async () => {
  const spec = await target('import-cost', 'const t=Date.now(); while(Date.now()-t<60){}\nexport const f=(x)=>x;');
  const { samples } = await runBenchmark(root, spec);
  assert.ok(Math.min(...samples) >= 55, `expected >= 55 ms, got ${samples}`);
});

test('a target that overwrites process.hrtime cannot zero its own time', async () => {
  const spec = await target(
    'fake-clock',
    'process.hrtime.bigint = () => 0n;\nexport const f=(n)=>{ const t=Date.now(); while(Date.now()-t<30){} return n; };',
    [[1]],
  );
  const { samples } = await runBenchmark(root, spec);
  assert.ok(Math.min(...samples) >= 25, `expected >= 25 ms, got ${samples}`);
});

test('a target that forges its own IPC reply is ignored', async () => {
  const spec = await target(
    'forged-reply',
    'process.send({ ok: true, ms: 0.001, digests: ["x"], previews: ["x"], nonce: "guess" });\nexport const f=(n)=>{ const t=Date.now(); while(Date.now()-t<30){} return n; };',
    [[1]],
  );
  const { samples } = await runBenchmark(root, spec);
  assert.ok(Math.min(...samples) >= 25, `expected >= 25 ms, got ${samples}`);
});

test('in-place mutation is part of the output: a no-op cannot replace a sort', async () => {
  const arrays = [[[3, 1, 2]]]; // one call, one argument: the array
  const sorts = await target('sort-inplace', 'export const f=(a)=>{ a.sort((x,y)=>x-y); };', arrays);
  const noop = await target('noop-inplace', 'export const f=(a)=>{};', arrays);
  const a = await runBenchmark(root, sorts);
  const b = await runBenchmark(root, noop);
  assert.notDeepEqual(a.digests, b.digests);
});

test('NODE_OPTIONS from the parent never reaches the measured process', async () => {
  const spec = await target('env', 'export const f=()=>process.env.NODE_OPTIONS ?? "unset";', [[]]);
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = '--max-old-space-size=64';
  try {
    const { previews } = await runBenchmark(root, spec);
    assert.match(previews[0]!, /unset/);
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
});

test('outputs that change between runs are refused, not averaged', async () => {
  const spec = await target('random', 'export const f=()=>Math.random();', [[]]);
  await assert.rejects(runBenchmark(root, spec), /outputs changed between runs/);
});

test('class instances differ from plain objects with the same fields', () => {
  class Point { x = 1; y = 2; }
  assert.notEqual(digest(new Point()), digest({ x: 1, y: 2 }));
  assert.notEqual(digest(new Number(5)), digest({}));
});

test('a warm-up input that is also a timed input is rejected', () => {
  const text = JSON.stringify({
    name: 'x',
    target: { module: 'a.js', export: 'f' },
    inputs: [[1], [2]],
    warmup: { inputs: [[2]] },
  });
  assert.throws(() => parseSpec(text), /warm-up input \[2\] is also a timed input/);
});

test('run counts outside 3 to 100 are refused', () => {
  for (const bad of [0, 1, 2, 101, 2.5, Number.NaN]) assert.throws(() => assertRuns(bad), RangeError);
  assert.equal(assertRuns(10), 10);
});

test('target modules and spec paths cannot point outside the checkout', () => {
  for (const module of ['../x.js', '/etc/passwd', 'a/../../x.js']) {
    assert.throws(
      () => parseSpec(JSON.stringify({ name: 'x', target: { module, export: 'f' }, inputs: [[1]] })),
      /inside the repository/,
    );
  }
});

test('warm-up overlap is detected whatever the key order', () => {
  const text = JSON.stringify({
    name: 'x',
    target: { module: 'a.js', export: 'f' },
    inputs: [[{ n: 30, m: 1 }]],
  }).replace('"inputs"', '"warmup":{"inputs":[[{"m":1,"n":30}]]},"inputs"');
  assert.throws(() => parseSpec(text), /also a timed input/);
});

test('digests tell apart errors with different fields, sparse holes, and boxed bigints', () => {
  const e404 = Object.assign(new Error('boom'), { status: 404 });
  const e500 = Object.assign(new Error('boom'), { status: 500 });
  assert.notEqual(digest(e404), digest(e500));
  // eslint-disable-next-line no-sparse-arrays
  assert.notEqual(digest([1, , 3]), digest([1, undefined, 3]));
  assert.notEqual(digest(Object(1n)), digest(Object(2n)));
});

test('timeoutMs is capped so it cannot overflow the timer', () => {
  const text = JSON.stringify({ name: 'x', target: { module: 'a.js' }, inputs: [[1]], timeoutMs: 2 ** 32 });
  assert.throws(() => parseSpec(text), /invalid/);
});

test('a target that keeps a timer alive and overrides process.exit leaves no process behind', async () => {
  const pidFile = path.join(root, 'orphan.pid');
  const spec = await target(
    'orphan',
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.exit = () => {}; setInterval(() => {}, 1000);\nexport const f=(n)=>n;`,
    [[1]],
  );
  await runBenchmark(root, spec, { runs: 3 });
  const pid = Number(await readFile(pidFile, 'utf8'));
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

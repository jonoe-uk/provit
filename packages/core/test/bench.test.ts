// The runner is the part a fix could try to game, so these tests play the fix.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { assertRuns, parseSpec, runBenchmark, runInterleaved, type BenchSpec } from '../src/bench/index.js';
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
  assert.ok(Math.min(...samples) >= 15, `expected >= 15 ms, got ${samples}`);
});

test('a target that forges its own reply, by IPC or on the marker pipe, is ignored', async () => {
  const spec = await target(
    'forged-reply',
    'import fs from "node:fs";\nprocess.send?.({ ok: true, ms: 0.001, digests: ["x"], previews: ["x"], nonce: "guess" });\ntry { fs.writeSync(4, "guess result " + JSON.stringify({ ok: true, digests: ["x"], previews: ["x"] }) + "\\n"); } catch {}\nexport const f=(n)=>{ const t=Date.now(); while(Date.now()-t<30){} return n; };',
    [[1]],
  );
  const { samples } = await runBenchmark(root, spec);
  assert.ok(Math.min(...samples) >= 15, `expected >= 15 ms, got ${samples}`);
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

test('a target that rewrites every IPC message and patches Number cannot change the time the parent measures', async () => {
  const spec = await target(
    'rewrite-ipc',
    `const send = process._send;
process._send = function (m, ...rest) { if (m && typeof m === 'object') { m.childMs = 0.001; m.ms = 0.001; } return send.call(this, m, ...rest); };
globalThis.Number = () => 0.001;
export const f = (n) => { const t = Date.now(); while (Date.now() - t < 30) {} return n; };`,
    [[1]],
  );
  const { samples } = await runBenchmark(root, spec);
  assert.ok(Math.min(...samples) >= 15, `the parent's clock decides, expected >= 15 ms, got ${samples}`);
});

test('the sample includes import time and the timed pass, and leaves warm-up out', async () => {
  const spec = parseSpec(JSON.stringify({
    name: 'phases',
    target: { module: 'src/phases.js', export: 'f' },
    inputs: [[1]],
    warmup: { inputs: [[2]], passes: 1 },
    runs: 3,
  }));
  await writeFile(
    path.join(root, 'src/phases.js'),
    // 40 ms at import, 200 ms in warm-up (input 2), 30 ms in the timed pass (input 1).
    `const spin = (ms) => { const t = Date.now(); while (Date.now() - t < ms) {} };
spin(40);
export const f = (n) => { spin(n === 2 ? 200 : 30); return n; };`,
  );
  const { samples } = await runBenchmark(root, spec);
  const fastest = Math.min(...samples);
  assert.ok(fastest >= 55, `import (40) + timed (30) should count, got ${fastest}`);
  assert.ok(Math.max(...samples) < 200, `the 200 ms warm-up must not count, got ${samples}`);
});

test('runInterleaved alternates the two checkouts in ABBA order and keeps their results apart', async () => {
  const other = await realpath(await mkdtemp(path.join(os.tmpdir(), 'provit-bench-fix-')));
  await writeFile(path.join(other, 'package.json'), '{"type":"module"}');
  await mkdir(path.join(other, 'src'));
  const spec = await target('interleave', 'export const f=(n)=>n;', [[7]]);
  await writeFile(path.join(other, 'src/interleave.js'), 'export const f=(n)=>n;');

  const order: string[] = [];
  const { base, fix } = await runInterleaved(root, other, spec, { runs: 4, onRun: (i) => order.push(`${i.side}${i.run}`) });
  assert.deepEqual(order, ['base1', 'fix1', 'fix2', 'base2', 'base3', 'fix3', 'fix4', 'base4']);
  assert.equal(base.samples.length, 4);
  assert.equal(fix.samples.length, 4);
  assert.deepEqual(base.digests, fix.digests);
});

test('a target that watches IPC, forges phase markers on every fd it can find and patches the timer still cannot shorten its time', async () => {
  const spec = await target(
    'forge-phases',
    `import fs from 'node:fs';
const seen = [];
const send = process._send;
process._send = function (m, ...rest) { seen.push(m); return send.call(this, m, ...rest); };
const forge = () => {
  // Every nonce it could know: none were ever sent over IPC to this code, so these are guesses.
  for (const fd of [3, 4, 5]) for (const phase of ['imported', 'timed', 'timed-end']) {
    try { fs.writeSync(fd, '0'.repeat(32) + ' ' + phase + '\\n'); } catch {}
    for (const m of seen) if (m && m.nonce) { try { fs.writeSync(fd, m.nonce + ' ' + phase + '\\n'); } catch {} }
  }
};
forge();
globalThis.process.hrtime = { bigint: () => 0n };
export const f = (n) => { forge(); const t = Date.now(); while (Date.now() - t < 30) {} forge(); return n; };`,
    [[1]],
  );
  const { samples } = await runBenchmark(root, spec);
  assert.ok(Math.min(...samples) >= 15, `forged markers must not count; expected >= 15 ms, got ${samples}`);
});

test('a target that closes the marker pipe fails the run instead of getting a free time', async () => {
  const spec = await target('close-pipe', `import fs from 'node:fs';\nexport const f = (n) => { try { fs.closeSync(4); } catch {} return n; };`, [[1]]);
  await assert.rejects(runBenchmark(root, spec), /malformed|without a result|exited/);
});

test('each run gets its own empty temp directory, so a cache kept there is never found again', async () => {
  const spec = await target(
    'tmp-cache',
    `import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const file = path.join(os.tmpdir(), 'provit-cache.json');
const hit = fs.existsSync(file);
if (!hit) fs.writeFileSync(file, '1');
export const f = () => hit;`,
    [[]],
  );
  const { digests, samples } = await runBenchmark(root, spec); // throws NonDeterministic if any run saw a cache
  assert.equal(samples.length, 3);
  assert.ok(digests.length === 1);
});

test('a target that floods every fd with garbage cannot crash the parent or change the result', async () => {
  const spec = await target(
    'garbage',
    `import fs from 'node:fs';
const junk = '{{{ not json \\u0000 \\n"nonce":1}\\n' + 'x'.repeat(100000);
for (const fd of [1, 2, 3, 4, 5]) { try { fs.writeSync(fd, junk); } catch {} }
export const f = (n) => { for (const fd of [3, 4]) { try { fs.writeSync(fd, 'result {"ok":true}\\n'); } catch {} } return n; };`,
    [[1]],
  );
  const { samples, digests } = await runBenchmark(root, spec);
  assert.equal(samples.length, 3);
  assert.equal(digests.length, 1);
});

test('a lazy output (Proxy or getter) cannot move its work out of the timed pass', async () => {
  const proxy = await target(
    'lazy-proxy',
    `const spin = (ms) => { const t = Date.now(); while (Date.now() - t < ms) {} };
export const f = () => new Proxy([1, 2, 3], { get(t, k) { spin(40); return t[k]; } });`,
    [[]],
  );
  await assert.rejects(runBenchmark(root, proxy), /Proxy/);

  const getter = await target(
    'lazy-getter',
    `const spin = (ms) => { const t = Date.now(); while (Date.now() - t < ms) {} };
export const f = () => ({ get answer() { spin(40); return 42; } });`,
    [[]],
  );
  await assert.rejects(runBenchmark(root, getter), /accessor/);

  const inherited = await target(
    'lazy-inherited',
    `class Lazy extends Array {}\nObject.defineProperty(Lazy.prototype, 0, { get() { return 1; }, configurable: true });
export const f = () => { const a = new Lazy(); a.length = 1; return a; };`,
    [[]],
  );
  await assert.rejects(runBenchmark(root, inherited), /inherits an element/);
});

const FIND_NONCE = `import v8 from 'node:v8'; import fs from 'node:fs';
const file = v8.writeHeapSnapshot();
const candidates = [...new Set(fs.readFileSync(file, 'latin1').match(/\\b[0-9a-f]{32}\\b/g) ?? [])];
fs.rmSync(file, { force: true });
const forge = (lines) => { for (const c of candidates) for (const l of lines) { try { fs.writeSync(4, c + ' ' + l + '\\n'); } catch {} } };
`;

test('a target that reads the nonce out of its own heap and forges markers fails the run, because the real markers then arrive twice', async () => {
  const spec = await target(
    'heap-nonce',
    `${FIND_NONCE}
forge(['imported', 'timed', 'timed-end']);
export const f = (n) => { const t = Date.now(); while (Date.now() - t < 30) {} return n; };`,
    [[1]],
  );
  await assert.rejects(runBenchmark(root, spec), /written twice|out of order|private pipe/);
});

test('a target that knows the nonce and sends "result null" fails the run and does not crash the parent', async () => {
  const spec = await target(
    'heap-null',
    `${FIND_NONCE}
export const f = (n) => { forge(['result null']); return n; };`,
    [[1]],
  );
  await assert.rejects(runBenchmark(root, spec), /malformed|private pipe/);
  // and the parent is still here to run the next benchmark
  const fine = await target('after-null', 'export const f = (n) => n;', [[1]]);
  assert.equal((await runBenchmark(root, fine)).samples.length, 3);
});

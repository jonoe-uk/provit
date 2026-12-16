// React benchmarks in headless Chrome, on the react-list example in a scratch git repo.
import assert from 'node:assert/strict';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import { runOnce } from '../src/bench/index.js';
import { NonDeterministicError, parseSpec, runBenchmark, scan, createBaseline, createFixWorktree, measureFix, renderReport } from '../src/index.js';
import { git } from '../src/git/index.js';
import { FIXTURES, REACT_FILE, REACT_SPEC, REPO_ROOT, makeScratchRepo } from './helpers.js';

const RUNS = 5;
const specText = (metric: Parameters<typeof REACT_SPEC>[0]) => readFile(path.join(REPO_ROOT, REACT_SPEC(metric)), 'utf8');

describe('React specs', () => {
  test('a React spec needs interactions or includeMount, and a node spec still parses without kind', async () => {
    const base = JSON.parse(await specText('render-count'));
    assert.equal(parseSpec(JSON.stringify(base)).kind, 'react');
    assert.throws(() => parseSpec(JSON.stringify({ ...base, interactions: [] })), /at least one interaction/);
    assert.throws(() => parseSpec(JSON.stringify({ ...base, includeMount: true })), /nothing to warm up/);
    assert.throws(() => parseSpec(JSON.stringify({ ...base, metric: 'time-ms' })), /invalid/);
    assert.throws(() => parseSpec(JSON.stringify({ ...base, component: { module: '../x.jsx' } })), /inside|outside|repository/i);
    const node = parseSpec(JSON.stringify({ name: 'x', target: { module: 'a.js', export: 'f' }, inputs: [[1]] }));
    assert.equal(node.kind, 'node');
    assert.equal(node.metric, 'time-ms');
  });
});

describe('React runs', { concurrency: false }, () => {
  let repo: string;
  before(async () => {
    repo = await makeScratchRepo('react-list');
  });

  test('render count is exact and repeatable, and the DOM digests cover mount plus each interaction', async () => {
    const spec = parseSpec(await specText('render-count'));
    assert.equal(spec.kind, 'react');
    if (spec.kind !== 'react') return;
    const a = await runOnce(repo, spec);
    const b = await runOnce(repo, spec);
    assert.equal(a.value, b.value, 'an exact count does not vary between runs');
    assert.equal(a.digests.length, 1 + spec.interactions.length);
    assert.deepEqual(a.digests, b.digests);
    // 'a' and 'n' re-render App and every visible row; Clear re-mounts the hidden rows. Exact, so a change here means the hook is wrong.
    assert.equal(a.value, 515);
    assert.match(a.react?.browser ?? '', /^\d+\.\d+/);
  });

  test('render time and interaction latency are positive milliseconds', async () => {
    for (const metric of ['render-time', 'interaction-latency'] as const) {
      const run = await runOnce(repo, parseSpec(await specText(metric)));
      assert.ok(run.value > 1 && run.value < 60_000, `${metric}: ${run.value}`);
    }
  });

  test('a component that does not compile, or throws while rendering, fails with a clear message', async () => {
    const spec = parseSpec(await specText('render-count'));
    assert.equal(spec.kind, 'react');
    if (spec.kind !== 'react') return;
    const file = path.join(repo, REACT_FILE);
    const original = await readFile(file, 'utf8');
    try {
      await writeFile(file, 'export default function App() { return <div>; }\n');
      await assert.rejects(runOnce(repo, spec), /could not bundle examples\/react-list\/src\/App\.jsx for the browser/);
      await writeFile(file, "export default function App() { throw new Error('boom'); }\n");
      await assert.rejects(runOnce(repo, spec), /boom/);
    } finally {
      await writeFile(file, original);
    }
  });

  test('a component that throws during an interaction fails the run instead of recording an empty page', async () => {
    const spec = parseSpec(await specText('render-count'));
    if (spec.kind !== 'react') return;
    const file = path.join(repo, REACT_FILE);
    const original = await readFile(file, 'utf8');
    try {
      await writeFile(
        file,
        `import { useState } from 'react';
         export default function App() {
           const [v, setV] = useState('');
           if (v === 'a') throw new Error('bad after typing');
           return <main><input name="filter" value={v} onChange={(e) => setV(e.target.value)} /><button type="button" onClick={() => setV('')}>Clear</button></main>;
         }\n`,
      );
      await assert.rejects(runOnce(repo, spec), /the component threw: bad after typing/);
    } finally {
      await writeFile(file, original);
    }
  });

  test('a render count that differs between runs of the same code is refused, not compared', async () => {
    const spec = parseSpec(await specText('render-count'));
    if (spec.kind !== 'react') return;
    const file = path.join(repo, REACT_FILE);
    const original = await readFile(file, 'utf8');
    try {
      // Output is identical every time; only whether an extra (invisible) state update happens is random.
      await writeFile(
        file,
        `import { useEffect, useState } from 'react';
         export default function App() {
           const [v, setV] = useState('');
           const [, setTick] = useState(0);
           useEffect(() => { if (v && Math.random() < 0.5) setTick((t) => t + 1); }, [v]);
           return <main><input name="filter" value={v} onChange={(e) => setV(e.target.value)} /><button type="button" onClick={() => setV('')}>Clear</button></main>;
         }\n`,
      );
      await assert.rejects(runBenchmark(repo, { ...spec, runs: 12 }), NonDeterministicError);
    } finally {
      await writeFile(file, original);
    }
  });

  test('without Chrome the error says how to fix it, and no browser is downloaded', async () => {
    const spec = parseSpec(await specText('render-count'));
    if (spec.kind !== 'react') return;
    const before = process.env.PROVIT_BROWSER;
    process.env.PROVIT_BROWSER = path.join(repo, 'no-such-chrome');
    try {
      await assert.rejects(runOnce(repo, spec), /could not start Chrome[\s\S]*PROVIT_BROWSER/);
    } finally {
      if (before === undefined) delete process.env.PROVIT_BROWSER;
      else process.env.PROVIT_BROWSER = before;
    }
  });

  test('scan ranks the slow component, with its location and how often it rendered', async () => {
    const result = await scan({ repo, specPath: REACT_SPEC('render-time'), top: 3 });
    const top = result.candidates[0]!;
    assert.equal(top.function, 'Row');
    assert.equal(top.file, REACT_FILE);
    assert.ok(top.line > 0);
    assert.ok((top.renders ?? 0) > 100);
  });
});

describe('React find -> fix -> measure', { concurrency: false }, () => {
  let repo: string;
  let countBaseline: string;
  let timeBaseline: string;

  before(async () => {
    repo = await makeScratchRepo('react-list');
    countBaseline = (await createBaseline({ repo, specPath: REACT_SPEC('render-count'), runs: RUNS })).id;
    timeBaseline = (await createBaseline({ repo, specPath: REACT_SPEC('render-time'), runs: RUNS })).id;
  });

  test('memoising the row is accepted on render count, with the browser recorded', async () => {
    const wt = await createFixWorktree({ repo, baselineId: countBaseline });
    await copyFile(path.join(FIXTURES, 'react-list.memo.jsx'), path.join(wt.path, REACT_FILE));
    const cmp = await measureFix({ repo, baselineId: countBaseline, worktree: wt.path });
    assert.equal(cmp.metric, 'render-count');
    assert.equal(cmp.verdict, 'improved');
    assert.equal(cmp.accepted, true);
    assert.equal(cmp.stats.before.median, 515);
    assert.equal(cmp.stats.after.median, 171);
    const md = renderReport(cmp);
    assert.match(md, /renders/);
    assert.match(md, /fewer renders/);
    assert.doesNotMatch(md, / ms/, 'a count is never printed as milliseconds');
    assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '');
  });

  test('caching only the score does not change the render count: no clear change', async () => {
    const wt = await createFixWorktree({ repo, baselineId: countBaseline });
    await copyFile(path.join(FIXTURES, 'react-list.usememo-score.jsx'), path.join(wt.path, REACT_FILE));
    const cmp = await measureFix({ repo, baselineId: countBaseline, worktree: wt.path });
    assert.equal(cmp.verdict, 'no-clear-change');
    assert.equal(cmp.accepted, false);
  });

  test('the same cache is a clear win on render time', async () => {
    const wt = await createFixWorktree({ repo, baselineId: timeBaseline });
    await copyFile(path.join(FIXTURES, 'react-list.usememo-score.jsx'), path.join(wt.path, REACT_FILE));
    const cmp = await measureFix({ repo, baselineId: timeBaseline, worktree: wt.path });
    assert.equal(cmp.metric, 'render-time');
    assert.equal(cmp.verdict, 'improved');
    assert.equal(cmp.accepted, true);
    assert.match(renderReport(cmp), / ms/);
  });

  test('a fix that renders less by dropping rows is faster but not equivalent, so rejected', async () => {
    const wt = await createFixWorktree({ repo, baselineId: countBaseline });
    await copyFile(path.join(FIXTURES, 'react-list.drops-rows.jsx'), path.join(wt.path, REACT_FILE));
    const cmp = await measureFix({ repo, baselineId: countBaseline, worktree: wt.path });
    assert.equal(cmp.verdict, 'improved');
    assert.equal(cmp.equivalence.equivalent, false);
    assert.equal(cmp.accepted, false);
    assert.match(renderReport(cmp), /not a valid fix/);
  });
});

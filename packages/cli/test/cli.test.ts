// The CLI end to end, in-process, on a scratch git repo. One real subprocess test checks the entry point.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { git, readTrailers } from '@jonoe/provit-core';
import { FIB_FILE, FIB_SPEC, FIXTURES, makeScratchRepo } from '../../core/test/helpers.js';
import { EXIT, run } from '../src/cli.js';

interface Result { code: number; out: string; err: string }

async function provit(cwd: string, ...argv: string[]): Promise<Result> {
  let out = '';
  let err = '';
  const code = await run(argv, { cwd, out: (t) => (out += t), err: (t) => (err += t) });
  return { code, out, err };
}

const json = <T = Record<string, any>>(r: Result): T => JSON.parse(r.out) as T;

describe('usage', () => {
  test('help, version and unknown commands', async () => {
    assert.equal((await provit('.', 'help')).code, 0);
    assert.match((await provit('.', '--help')).out, /measure\s+--baseline <id> --worktree <path>/);
    assert.match((await provit('.', '--version')).out, /^\d+\.\d+\.\d+/);
    const bad = await provit('.', 'frobnicate');
    assert.equal(bad.code, EXIT.error);
    assert.match(bad.err, /unknown command "frobnicate"/);
    assert.equal((await provit('.')).code, EXIT.error);
    for (const inherited of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      assert.equal((await provit('.', inherited)).code, EXIT.error, inherited);
    }
  });

  test('missing and unknown options are usage errors, not stack traces', async () => {
    const missing = await provit('.', 'measure', '--baseline', 'base-20261216000000-abcd');
    assert.equal(missing.code, EXIT.error);
    assert.match(missing.err, /missing --worktree/);
    const unknown = await provit('.', 'baseline', '--nope');
    assert.equal(unknown.code, EXIT.error);
    assert.doesNotMatch(unknown.err, /at .*\.ts/);
    const runs = await provit('.', 'baseline', '--runs', 'ten');
    assert.match(runs.err, /whole number/);
  });
});

describe('check (the CI gate)', () => {
  const write = async (report: unknown) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'provit-check-'));
    const file = path.join(dir, 'provit-report.json');
    await writeFile(file, JSON.stringify(report));
    return file;
  };

  /** The shape `provit report` writes, with the fields check relies on. */
  const report = (verdict: string, equivalent: boolean, accepted = verdict === 'improved' && equivalent) => ({
    id: 'cmp-20261216000000-abcd',
    verdict,
    accepted,
    equivalence: { equivalent },
    baseCommit: 'a'.repeat(40),
    diffHash: 'b'.repeat(64),
    stats: { changePct: -0.2, before: { n: 10 } },
  });

  test('exit codes follow the verdict and the output check', async () => {
    const cases: [string, boolean, number][] = [
      ['improved', true, EXIT.accepted],
      ['no-clear-change', true, EXIT.noChange],
      ['regressed', true, EXIT.failed],
      ['improved', false, EXIT.failed],
    ];
    for (const [verdict, equivalent, expected] of cases) {
      const file = await write(report(verdict, equivalent));
      assert.equal((await provit('.', 'check', file)).code, expected, `${verdict} equivalent=${equivalent}`);
    }
  });

  test('anything that is not a real PROVIT report is an error, never a pass', async () => {
    // The two fields alone, which a person could type by hand.
    assert.equal((await provit('.', 'check', await write({ verdict: 'improved', equivalence: { equivalent: true } }))).code, EXIT.error);
    // Looks complete but contradicts itself.
    assert.equal((await provit('.', 'check', await write(report('improved', true, false)))).code, EXIT.error);
    assert.equal((await provit('.', 'check', await write(report('improved', false, true)))).code, EXIT.error);
    assert.equal((await provit('.', 'check', await write({ verdict: 'fine' }))).code, EXIT.error);
    assert.equal((await provit('.', 'check', await write({}))).code, EXIT.error);
    assert.equal((await provit('.', 'check', '/no/such/file.json')).code, EXIT.error);
    assert.equal((await provit('.', 'check')).code, EXIT.error);
    const good = await write(report('improved', true));
    assert.equal((await provit('.', 'check', good, good)).code, EXIT.error, 'only one report at a time');
  });
});

describe('scan, baseline, worktree, measure, report', { concurrency: false }, () => {
  let repo: string;
  let baselineId: string;

  before(async () => {
    repo = await makeScratchRepo();
  });

  test('scan ranks the planted slowdown first and finds the spec on its own', async () => {
    const r = await provit(repo, 'scan', '--json');
    assert.equal(r.code, 0, r.err);
    const result = json<{ specPath: string; candidates: { function: string; file: string; selfPct: number }[] }>(r);
    assert.equal(result.specPath, FIB_SPEC);
    assert.equal(result.candidates[0]?.function, 'fib');
    assert.equal(result.candidates[0]?.file, FIB_FILE);
    assert.ok(result.candidates[0]!.selfPct > 50, `fib should dominate the run, got ${result.candidates[0]!.selfPct}%`);
    assert.match((await provit(repo, 'scan')).out, /1\s+fib\s+examples\/node-fib\/src\/fib\.js:2/);
  });

  test('scan asks for --spec when the base has none', async () => {
    const empty = await mkdtemp(path.join(os.tmpdir(), 'provit-empty-'));
    execFileSync('git', ['init', '-q', '-b', 'main', empty]);
    execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: empty });
    const r = await provit(empty, 'scan');
    assert.equal(r.code, EXIT.error);
    assert.match(r.err, /no provit\.bench\.json on main/);
  });

  test('baseline prints a small summary and records the exact command', async () => {
    const r = await provit(repo, 'baseline', '--runs', '5', '--json');
    assert.equal(r.code, 0, r.err);
    const b = json<{ id: string; runs: number; command: string; median: number }>(r);
    baselineId = b.id;
    assert.match(b.id, /^base-\d{14}-[0-9a-f]{4}$/);
    assert.equal(b.runs, 5);
    assert.equal(b.command, 'provit baseline --runs 5 --json');
    assert.ok(!('samples' in b), 'tool-style output stays small: no raw samples');
    assert.match(r.err, /before\s+5\/5/, 'progress goes to stderr, not into the JSON');
  });

  test('--repo is recorded as an absolute path, so the printed command works from anywhere', async () => {
    const r = await provit(path.dirname(repo), 'baseline', '--repo', path.basename(repo), '--runs', '3', '--json');
    assert.equal(r.code, 0, r.err);
    assert.equal(json<{ command: string }>(r).command, `provit baseline --repo ${repo} --runs 3 --json`);
  });

  test('a good fix goes worktree -> measure (exit 0) -> report (commit with trailers) -> check (exit 0)', async () => {
    const wt = json<{ path: string; branch: string }>(await provit(repo, 'worktree', '--baseline', baselineId, '--json'));
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));

    const m = await provit(repo, 'measure', '--baseline', baselineId, '--worktree', wt.path, '--json');
    assert.equal(m.code, EXIT.accepted, m.err);
    const cmp = json<{ id: string; verdict: string; accepted: boolean; command: string }>(m);
    assert.equal(cmp.verdict, 'improved');
    assert.equal(cmp.accepted, true);
    assert.match(cmp.command, /^provit measure --baseline base-/);

    const rep = await provit(repo, 'report', '--comparison', cmp.id, '--json');
    assert.equal(rep.code, 0, rep.err);
    const published = json<{ commit: string; committed: boolean }>(rep);
    assert.equal(published.committed, true);

    assert.deepEqual(await readTrailers(wt.path), {
      'Provit-Metric': 'time-ms',
      'Provit-Result': 'improved',
      'Provit-Equivalent': 'yes',
      'Provit-Report': 'provit-report.json',
    });
    assert.match((await git(wt.path, ['log', '-1', '--format=%s'])).trim(), /^provit: fib is [\d.]+% faster/);
    assert.deepEqual(
      (await git(wt.path, ['show', '--name-only', '--format=', 'HEAD'])).trim().split('\n').sort(),
      [FIB_FILE, 'provit-report.json', 'provit-report.md'],
    );

    const md = await readFile(path.join(wt.path, 'provit-report.md'), 'utf8');
    assert.match(md, /Baseline: `provit baseline --runs 5 --json`/);
    assert.match(md, /Measure: `provit measure --baseline base-/);

    assert.equal((await provit('.', 'check', path.join(wt.path, 'provit-report.json'))).code, EXIT.accepted);

    // Running report again changes nothing.
    const again = json<{ commit: string; committed: boolean }>(await provit(repo, 'report', '--comparison', cmp.id, '--json'));
    assert.equal(again.committed, false);
    assert.equal(again.commit, published.commit);

    assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '', 'the user tree stays clean');
  });

  test('a fast fix with wrong outputs exits 1, is committed honestly, and fails check', async () => {
    const wt = json<{ path: string }>(await provit(repo, 'worktree', '--baseline', baselineId, '--json'));
    await copyFile(path.join(FIXTURES, 'fib.binet-floor.js'), path.join(wt.path, FIB_FILE));

    const m = await provit(repo, 'measure', '--baseline', baselineId, '--worktree', wt.path, '--json');
    assert.equal(m.code, EXIT.failed);
    const cmp = json<{ id: string; equivalent: boolean; mismatches: unknown[] }>(m);
    assert.equal(cmp.equivalent, false);
    assert.ok(cmp.mismatches.length > 0);

    await provit(repo, 'report', '--comparison', cmp.id);
    assert.equal((await readTrailers(wt.path))['Provit-Equivalent'], 'no');
    assert.equal((await provit('.', 'check', path.join(wt.path, 'provit-report.json'))).code, EXIT.failed);
  });

  test('report refuses if the code changed after it was measured', async () => {
    const wt = json<{ path: string }>(await provit(repo, 'worktree', '--baseline', baselineId, '--json'));
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
    const cmp = json<{ id: string }>(await provit(repo, 'measure', '--baseline', baselineId, '--worktree', wt.path, '--json'));

    await writeFile(path.join(wt.path, FIB_FILE), '// changed after measuring\nexport const fib = (n) => n;\n');
    const r = await provit(repo, 'report', '--comparison', cmp.id);
    assert.equal(r.code, EXIT.error);
    assert.match(r.err, /changed since comparison .* measured it/);
    await assert.rejects(readFile(path.join(wt.path, 'provit-report.md')), 'no report may be written for unmeasured code');
  });

  test('human output names the next step', async () => {
    const wt = json<{ path: string }>(await provit(repo, 'worktree', '--baseline', baselineId, '--json'));
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
    const m = await provit(repo, 'measure', '--baseline', baselineId, '--worktree', wt.path);
    assert.match(m.out, /fib is [\d.]+% faster/);
    assert.match(m.out, /outputs matched on 3 inputs/);
    assert.match(m.out, /Next: provit report --comparison cmp-/);
    assert.match(m.out, /Ran: provit measure --baseline base-\S+ --worktree \//);
  });
});

test('the real entry point sets the exit code', () => {
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const spawn = (...args: string[]) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ['--import', 'tsx', main, ...args], { encoding: 'utf8', stdio: 'pipe' }) };
    } catch (e) {
      const err = e as { status: number; stderr: string };
      return { code: err.status, out: err.stderr };
    }
  };
  assert.equal(spawn('--version').code, 0);
  const bad = spawn('nope');
  assert.equal(bad.code, EXIT.error);
  assert.match(bad.out, /unknown command/);
});

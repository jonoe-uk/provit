// The CLI end to end, in-process, on a scratch git repo. One real subprocess test checks the entry point.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { diffFingerprint, git, readTrailers } from '@jonoe/provit-core';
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
      assert.equal((await provit('.', 'check', '--file-only', file)).code, expected, `${verdict} equivalent=${equivalent}`);
    }
  });

  test('anything that is not a real PROVIT report is an error, never a pass', async () => {
    // The two fields alone, which a person could type by hand.
    assert.equal((await provit('.', 'check', '--file-only', await write({ verdict: 'improved', equivalence: { equivalent: true } }))).code, EXIT.error);
    // Looks complete but contradicts itself.
    assert.equal((await provit('.', 'check', '--file-only', await write(report('improved', true, false)))).code, EXIT.error);
    assert.equal((await provit('.', 'check', '--file-only', await write(report('improved', false, true)))).code, EXIT.error);
    assert.equal((await provit('.', 'check', '--file-only', await write({ verdict: 'fine' }))).code, EXIT.error);
    assert.equal((await provit('.', 'check', '--file-only', await write({}))).code, EXIT.error);
    assert.equal((await provit('.', 'check', '--file-only', '/no/such/file.json')).code, EXIT.error);
    assert.equal((await provit('.', 'check')).code, EXIT.error);
    const good = await write(report('improved', true));
    assert.equal((await provit('.', 'check', '--file-only', good, good)).code, EXIT.error, 'only one report at a time');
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
    // The share is of the whole process, Node's own startup included: about 60% on a quiet machine, under 50% on a busy CI runner.
    assert.ok(result.candidates[0]!.selfPct > 25, `fib should be a large share of the run, got ${result.candidates[0]!.selfPct}%`);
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

  /** A fix that was measured and reported, ready for check and pr to look at. */
  async function reported(fixture = 'fib.memoise.js') {
    const wt = json<{ path: string; branch: string }>(await provit(repo, 'worktree', '--baseline', baselineId, '--json'));
    await copyFile(path.join(FIXTURES, fixture), path.join(wt.path, FIB_FILE));
    const cmp = json<{ id: string }>(await provit(repo, 'measure', '--baseline', baselineId, '--worktree', wt.path, '--json'));
    await provit(repo, 'report', '--comparison', cmp.id);
    return { wt, cmp, file: path.join(wt.path, 'provit-report.json') };
  }
  const commitAll = (dir: string, message: string) =>
    git(dir, ['-c', 'user.name=x', '-c', 'user.email=x@x.invalid', 'commit', '-qam', message]);

  test('check also verifies the report against git: tampering with the file, the claim or the code is caught', async () => {
    const { wt, file } = await reported();
    assert.equal((await provit('.', 'check', file)).code, EXIT.accepted);

    // 1. Edit the working copy after the commit.
    const original = await readFile(file, 'utf8');
    await writeFile(file, original.replace('"improved"', '"no-clear-change"'));
    let r = await provit('.', 'check', file);
    assert.equal(r.code, EXIT.error);
    assert.match(r.err, /differs from the committed copy/);
    await writeFile(file, original);

    // 2. Change the code after the report.
    await writeFile(path.join(wt.path, FIB_FILE), `${await readFile(path.join(wt.path, FIB_FILE), 'utf8')}\n// sneaked in\n`);
    await commitAll(wt.path, 'change after measuring');
    r = await provit('.', 'check', file);
    assert.equal(r.code, EXIT.error);
    assert.match(r.err, /not the code the report measured/);
  });

  test('a forged report that flips a regressed fix to accepted is caught by the commit trailers', async () => {
    const { wt, file } = await reported('fib.binet-floor.js');
    assert.equal((await provit('.', 'check', file)).code, EXIT.failed, 'honest report: outputs differ');

    const forged = JSON.parse(await readFile(file, 'utf8'));
    forged.accepted = true;
    forged.equivalence.equivalent = true;
    await writeFile(file, JSON.stringify(forged, null, 2));
    // Amend, so the honest commit message and its trailers stay; only the report's claim changes.
    await git(wt.path, ['-c', 'user.name=x', '-c', 'user.email=x@x.invalid', 'commit', '-qa', '--amend', '--no-edit', '--no-verify']);
    assert.equal((await provit('.', 'check', '--file-only', file)).code, EXIT.accepted, 'the file alone looks fine');
    const r = await provit('.', 'check', file);
    assert.equal(r.code, EXIT.error);
    assert.match(r.err, /Provit-Equivalent: no, the report says yes/);
  });

  test('on the measuring machine a report whose id names no stored record is refused, unless --no-record says it was measured elsewhere', async () => {
    const { wt, file } = await reported();
    const report = JSON.parse(await readFile(file, 'utf8'));
    report.id = 'cmp-20991231235959-0000';
    await writeFile(file, JSON.stringify(report, null, 2));
    await git(wt.path, ['-c', 'user.name=x', '-c', 'user.email=x@x.invalid', 'commit', '-qa', '--amend', '--no-edit', '--no-verify']);
    const r = await provit('.', 'check', file);
    assert.equal(r.code, EXIT.error);
    assert.match(r.err, /none is cmp-20991231235959-0000/);
    const elsewhere = await provit('.', 'check', '--no-record', file);
    assert.equal(elsewhere.code, EXIT.accepted);
    assert.match(elsewhere.out, /not that the numbers were measured here/);
  });

  test('check needs a git repository unless --file-only is given', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'provit-nogit-'));
    const { file } = await reported();
    const copy = path.join(dir, 'provit-report.json');
    await copyFile(file, copy);
    const r = await provit('.', 'check', copy);
    assert.equal(r.code, EXIT.error);
    assert.match(r.err, /not inside a git repository/);
    assert.equal((await provit('.', 'check', '--file-only', copy)).code, EXIT.accepted);
  });

  describe('pr', () => {
    let remote: string;
    let argsFile: string;
    let bodyCopy: string;
    let oldPath: string | undefined;

    before(async () => {
      remote = await mkdtemp(path.join(os.tmpdir(), 'provit-remote-'));
      execFileSync('git', ['init', '-q', '--bare', remote]);
      execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo });

      // A stand-in for `gh` that records its arguments, so no real GitHub is touched.
      const bin = await mkdtemp(path.join(os.tmpdir(), 'provit-gh-'));
      argsFile = path.join(bin, 'args.txt');
      bodyCopy = path.join(bin, 'body.md');
      await writeFile(
        path.join(bin, 'gh'),
        `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nwhile [ $# -gt 0 ]; do if [ "$1" = "--body-file" ]; then cp "$2" "${bodyCopy}"; fi; shift; done\necho "https://github.example/jonoe-uk/provit/pull/7"\n`,
      );
      await chmod(path.join(bin, 'gh'), 0o755);
      oldPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    });

    test('pushes the branch and opens a PR whose body is the report, for an accepted fix only', async () => {
      const { wt, cmp } = await reported();
      const r = await provit(repo, 'pr', '--comparison', cmp.id, '--json');
      assert.equal(r.code, 0, r.err);
      const pr = json<{ url: string; branch: string; base: string; commit: string }>(r);
      assert.equal(pr.url, 'https://github.example/jonoe-uk/provit/pull/7');
      assert.equal(pr.base, 'main');

      const heads = execFileSync('git', ['ls-remote', '--heads', remote], { encoding: 'utf8' });
      assert.match(heads, new RegExp(`refs/heads/${wt.branch}$`, 'm'));
      const args = (await readFile(argsFile, 'utf8')).trim().split('\n');
      assert.deepEqual(args.slice(0, 6), ['pr', 'create', '--head', wt.branch, '--base', 'main']);
      const bodyArg = args[args.indexOf('--body-file') + 1]!;
      assert.ok(!bodyArg.startsWith(wt.path), 'the body is not read from the fix worktree');
      assert.equal(await readFile(bodyCopy, 'utf8'), await git(wt.path, ['show', 'HEAD:provit-report.md']), 'the body is the committed report');
      assert.equal(pr.commit, (await git(wt.path, ['rev-parse', 'HEAD'])).trim());
      assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '', 'the user tree stays clean');
    });

    test('a symlink or edit in the working copy of provit-report.md never reaches the PR body', async () => {
      const { wt, cmp } = await reported();
      const secret = path.join(wt.path, '..', 'secret.txt');
      await writeFile(secret, 'TOP SECRET');
      await rm(path.join(wt.path, 'provit-report.md'));
      await symlink(secret, path.join(wt.path, 'provit-report.md'));
      const r = await provit(repo, 'pr', '--comparison', cmp.id);
      assert.equal(r.code, 0, r.err);
      const body = await readFile(bodyCopy, 'utf8');
      assert.doesNotMatch(body, /TOP SECRET/);
      assert.match(body, /^# PROVIT proof/);
    });

    test('a branch that is detached, or moved to other code, is refused', async () => {
      const a = await reported();
      await git(a.wt.path, ['checkout', '-q', '--detach']);
      const detached = await provit(repo, 'pr', '--comparison', a.cmp.id);
      assert.equal(detached.code, EXIT.error);
      assert.match(detached.err, /not on provit\//);

      const b = await reported();
      await writeFile(path.join(b.wt.path, FIB_FILE), `${await readFile(path.join(b.wt.path, FIB_FILE), 'utf8')}\n// unmeasured\n`);
      await commitAll(b.wt.path, 'unmeasured change');
      const moved = await provit(repo, 'pr', '--comparison', b.cmp.id);
      assert.equal(moved.code, EXIT.error);
      assert.match(moved.err, /does not check out against git|not the code/);
    });

    test('a report re-forged for new code, with matching fingerprint and trailers, fails against the measurement record', async () => {
      const { wt, cmp, file } = await reported();
      // 1. unmeasured code goes in, as a new commit
      await writeFile(path.join(wt.path, FIB_FILE), `${await readFile(path.join(wt.path, FIB_FILE), 'utf8')}\nexport const sneaky = 1;\n`);
      await commitAll(wt.path, 'unmeasured change');
      // 2. the forger recomputes the fingerprint of what is now there and writes it into the report
      const report = JSON.parse(await readFile(file, 'utf8'));
      report.diffHash = await diffFingerprint(wt.path, report.baseCommit, { committed: true });
      await writeFile(file, JSON.stringify(report, null, 2));
      // 3. and amends the commit with the same trailers (--no-edit keeps them)
      await git(wt.path, ['-c', 'user.name=x', '-c', 'user.email=x@x.invalid', 'commit', '-qa', '--amend', '--no-edit', '--no-verify']);

      const check = await provit('.', 'check', file);
      assert.equal(check.code, EXIT.error);
      assert.match(check.err, /differs from the measurement record/);
      assert.equal((await provit('.', 'check', '--file-only', file)).code, EXIT.accepted, 'the file alone is fine');
      const pr = await provit(repo, 'pr', '--comparison', cmp.id);
      assert.equal(pr.code, EXIT.error);
      assert.match(pr.err, /differs from the measurement record|not the code that was measured/);
    });

    test('no PR for a fix whose outputs differ, or whose report was never committed', async () => {
      const bad = await reported('fib.binet-floor.js');
      const r = await provit(repo, 'pr', '--comparison', bad.cmp.id);
      assert.equal(r.code, EXIT.error);
      assert.match(r.err, /no proof, no PR/);

      const wt = json<{ path: string }>(await provit(repo, 'worktree', '--baseline', baselineId, '--json'));
      await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
      const cmp = json<{ id: string }>(await provit(repo, 'measure', '--baseline', baselineId, '--worktree', wt.path, '--json'));
      const unpublished = await provit(repo, 'pr', '--comparison', cmp.id);
      assert.equal(unpublished.code, EXIT.error);
      assert.match(unpublished.err, /does not check out against git/);
    });

    test('an unknown remote is a clear error, and nothing is pushed', async () => {
      const { cmp } = await reported();
      const r = await provit(repo, 'pr', '--comparison', cmp.id, '--remote', 'nowhere');
      assert.equal(r.code, EXIT.error);
      assert.match(r.err, /no git remote named "nowhere"/);
      assert.equal((await provit(repo, 'pr', '--comparison', cmp.id, '--remote', '-evil')).code, EXIT.error);
    });

    test('pr needs --comparison', async () => {
      assert.match((await provit(repo, 'pr')).err, /missing --comparison/);
    });

    after(() => {
      if (oldPath !== undefined) process.env.PATH = oldPath;
    });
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

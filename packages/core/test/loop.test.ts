// End to end on the node-fib example, in a scratch git repo: baseline -> worktree -> fix -> measure -> report.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import { createBaseline, createFixWorktree, measureFix, MeasureRefused, renderReport, renderReportJson } from '../src/index.js';
import { git } from '../src/git/index.js';
import { FIB_FILE, FIB_SPEC, FIXTURES, makeScratchRepo } from './helpers.js';

const RUNS = 5; // fewer runs than the spec's 10, to keep the test quick

describe('find -> fix -> measure -> report', { concurrency: false }, () => {
  let repo: string;
  let baselineId: string;

  before(async () => {
    repo = await makeScratchRepo();
    const baseline = await createBaseline({ repo, specPath: FIB_SPEC, runs: RUNS, command: 'npm run day1' });
    baselineId = baseline.id;
    assert.equal(baseline.samples.length, RUNS);
    assert.equal(baseline.digests.length, 3);
  });

  test('a valid fix is improved, equivalent and accepted; the user tree stays untouched', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    assert.match(wt.branch, /^provit\/fib-[0-9a-f]{4}$/);
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));

    const cmp = await measureFix({ repo, baselineId, worktree: wt.path, command: 'npm run day1' });
    assert.equal(cmp.verdict, 'improved');
    assert.equal(cmp.equivalence.equivalent, true);
    assert.equal(cmp.accepted, true);
    assert.equal(cmp.diff.files[0]?.path, FIB_FILE);
    assert.ok(cmp.stats.changePct < -0.9);

    const md = renderReport(cmp);
    assert.match(md, /^# PROVIT proof: fib is [\d.]+% faster/);
    assert.match(md, /Verdict: improved/);
    assert.match(md, /npm run day1/);
    assert.equal(JSON.parse(renderReportJson(cmp)).verdict, 'improved');

    assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '', 'main working tree must stay clean');
    assert.equal((await git(repo, ['branch', '--show-current'])).trim(), 'main');
  });

  test('a faster fix that changes outputs is rejected', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    await copyFile(path.join(FIXTURES, 'fib.binet-floor.js'), path.join(wt.path, FIB_FILE));

    const cmp = await measureFix({ repo, baselineId, worktree: wt.path });
    assert.equal(cmp.equivalence.equivalent, false);
    assert.equal(cmp.accepted, false);
    assert.ok(cmp.equivalence.mismatches.length >= 1);
    assert.match(renderReport(cmp), /not a valid fix/);
  });

  test('a fix cannot change its own benchmark: the spec comes from the baseline', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
    // Tamper: make the benchmark trivially easy on the fix branch.
    const specFile = path.join(wt.path, FIB_SPEC);
    const spec = JSON.parse(await readFile(specFile, 'utf8'));
    spec.inputs = [[1]];
    await writeFile(specFile, JSON.stringify(spec));

    const cmp = await measureFix({ repo, baselineId, worktree: wt.path });
    assert.equal(cmp.equivalence.checked, 3, 'still measured against the three inputs from main');
  });

  test('refuses to measure a worktree with no changes', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), MeasureRefused);
  });

  test('refuses the user\'s own checkout as a fix worktree and leaves it untouched', async () => {
    await writeFile(path.join(repo, 'scratch.txt'), 'uncommitted work');
    await assert.rejects(measureFix({ repo, baselineId, worktree: repo }), /not a PROVIT fix worktree/);
    const status = await git(repo, ['status', '--porcelain']);
    assert.equal(status.trim(), '?? scratch.txt', 'nothing may be staged in the user\'s tree');
    await rm(path.join(repo, 'scratch.txt'));
  });

  test('re-derives the spec from the base commit instead of trusting the record', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
    const recordPath = path.join(repo, '.git/provit/baselines', `${baselineId}.json`);
    const original = await readFile(recordPath, 'utf8');
    const record = JSON.parse(original);
    try {
      const forged = { ...record, spec: { ...record.spec, inputs: [[1]], target: { module: '../../outside.js', export: 'x' } } };
      await writeFile(recordPath, JSON.stringify(forged));
      const cmp = await measureFix({ repo, baselineId, worktree: wt.path });
      assert.equal(cmp.equivalence.checked, 3, 'inputs come from the committed spec, not the record');

      await writeFile(recordPath, JSON.stringify({ ...record, baseCommit: '--output=/tmp/pwned' }));
      await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), /invalid base commit/);

      await writeFile(recordPath, JSON.stringify({ ...record, specHash: 'deadbeef' }));
      await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), /does not match the benchmark spec/);
    } finally {
      await writeFile(recordPath, original);
    }
  });

  test('refuses git-ignored files in the fix worktree: they change what runs but are not in the diff', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
    await writeFile(path.join(wt.path, '.gitignore'), 'stub.js\n');
    await writeFile(path.join(wt.path, 'stub.js'), '// not in the diff');
    await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), /git-ignored files.*stub\.js/);
  });

  test('refuses a worktree that already holds report files, so a fix cannot hide data in them', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
    await writeFile(path.join(wt.path, 'provit-report.json'), '{"lookup": [1, 2, 3]}');
    await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), /provit-report\.json already exists/);
  });

  test('refuses a base commit that only exists on a fix branch', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    const specFile = path.join(wt.path, FIB_SPEC);
    const easier = JSON.stringify({ ...JSON.parse(await readFile(specFile, 'utf8')), inputs: [[1]], warmup: undefined });
    await writeFile(specFile, easier);
    await git(wt.path, ['-c', 'user.name=x', '-c', 'user.email=x@x.invalid', 'commit', '-qam', 'easier spec']);
    const forgedCommit = (await git(wt.path, ['rev-parse', 'HEAD'])).trim();

    const recordPath = path.join(repo, '.git/provit/baselines', `${baselineId}.json`);
    const original = await readFile(recordPath, 'utf8');
    try {
      const forged = { ...JSON.parse(original), baseCommit: forgedCommit, specHash: createHash('sha256').update(easier).digest('hex') };
      await writeFile(recordPath, JSON.stringify(forged));
      await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), /out of date/);
      await writeFile(recordPath, JSON.stringify({ ...forged, baseRef: wt.branch }));
      await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), /PROVIT fix branch/);
    } finally {
      await writeFile(recordPath, original);
    }
  });

  test('refuses a crafted folder under provit/worktrees that points at the main git dir', async () => {
    const crafted = path.join(repo, '.git/provit/worktrees/crafted');
    await mkdir(crafted, { recursive: true });
    await writeFile(path.join(crafted, '.git'), `gitdir: ${path.join(repo, '.git')}\n`);
    await writeFile(path.join(crafted, 'x.txt'), 'x');
    const indexBefore = await readFile(path.join(repo, '.git/index'));
    await assert.rejects(measureFix({ repo, baselineId, worktree: crafted }));
    assert.deepEqual(await readFile(path.join(repo, '.git/index')), indexBefore, 'the user\'s index must not change');
  });

  test('refuses a subdirectory of a fix worktree', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    await assert.rejects(measureFix({ repo, baselineId, worktree: path.join(wt.path, 'examples') }), /not the root/);
  });

  test('refuses a fix whose benchmark leaves files behind', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    const fix = (await readFile(path.join(FIXTURES, 'fib.memoise.js'), 'utf8')) +
      "\nimport { writeFileSync } from 'node:fs';\nwriteFileSync('leaked-cache.txt', '1');\n";
    await writeFile(path.join(wt.path, FIB_FILE), fix);
    await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), /created or changed files/);
  });

  test('refuses to compare across a different environment', async () => {
    const wt = await createFixWorktree({ repo, baselineId });
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
    const recordPath = path.join(repo, '.git/provit/baselines', `${baselineId}.json`);
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    await writeFile(recordPath, JSON.stringify({ ...record, env: { ...record.env, node: 'v0.0.0' } }));

    await assert.rejects(measureFix({ repo, baselineId, worktree: wt.path }), /node: baseline v0\.0\.0/);
  });

  test('refuses a baseline id that tries to escape the records folder', async () => {
    await assert.rejects(
      measureFix({ repo, baselineId: '../../etc/passwd', worktree: repo }),
      /invalid baseline id/,
    );
  });
});

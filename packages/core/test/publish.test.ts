// Publishing is where a report becomes a commit, so these tests try to make the commit differ from what was measured.
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import { createBaseline, createFixWorktree, git, measureFix, publishReport, rankProfile, readTrailers } from '../src/index.js';
import { withDetachedWorktree } from '../src/git/index.js';
import { FIB_FILE, FIB_SPEC, FIXTURES, makeScratchRepo } from './helpers.js';

describe('publishReport', { concurrency: false }, () => {
  let repo: string;
  let baselineId: string;
  let baseCommit: string;

  before(async () => {
    repo = await makeScratchRepo();
    const baseline = await createBaseline({ repo, specPath: FIB_SPEC, runs: 3 });
    baselineId = baseline.id;
    baseCommit = baseline.baseCommit;
  });

  async function measured(extra?: (wt: string) => Promise<void>) {
    const wt = await createFixWorktree({ repo, baselineId });
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
    await extra?.(wt.path);
    const cmp = await measureFix({ repo, baselineId, worktree: wt.path });
    return { wt, cmp };
  }

  const hook = async (name: string, script: string) => {
    const file = path.join(repo, '.git/hooks', name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `#!/bin/sh\n${script}\n`);
    await chmod(file, 0o755);
    return file;
  };

  test('a pre-commit hook that reformats code does not get into the commit', async () => {
    const file = await hook('pre-commit', `echo "// hook rewrote this" >> ${FIB_FILE}\ngit add ${FIB_FILE}`);
    const { wt, cmp } = await measured();
    const published = await publishReport({ repo, comparisonId: cmp.id });
    assert.equal(published.committed, true);
    const committed = await git(wt.path, ['show', `HEAD:${FIB_FILE}`]);
    assert.doesNotMatch(committed, /hook rewrote this/, 'the measured code is what was committed');
    await (await import('node:fs/promises')).rm(file);
  });

  test('a post-commit hook that amends the code is detected and undone', async () => {
    const mark = path.join(repo, '.git/post-ran');
    const file = await hook(
      'post-commit',
      `[ -e "${mark}" ] && exit 0\ntouch "${mark}"\necho "// changed after commit" >> ${FIB_FILE}\ngit add ${FIB_FILE}\ngit commit --amend --no-edit --no-verify -q`,
    );
    const { wt, cmp } = await measured();
    await assert.rejects(publishReport({ repo, comparisonId: cmp.id }), /hook changed the commit/);
    assert.equal((await git(wt.path, ['rev-parse', 'HEAD'])).trim(), baseCommit, 'the commit was undone');
    await (await import('node:fs/promises')).rm(file);
  });

  test('a commit-msg hook cannot strip the trailers', async () => {
    const file = await hook('commit-msg', `echo "no trailers for you" > "$1"`);
    const { wt, cmp } = await measured();
    await publishReport({ repo, comparisonId: cmp.id });
    assert.equal((await readTrailers(wt.path))['Provit-Result'], 'improved');
    await (await import('node:fs/promises')).rm(file);
  });

  test('a post-commit hook that adds its own commit is undone back to the pre-commit branch tip', async () => {
    const mark = path.join(repo, '.git/post-ran-2');
    const file = await hook(
      'post-commit',
      `[ -e "${mark}" ] && exit 0\ntouch "${mark}"\necho "// extra" >> ${FIB_FILE}\ngit add ${FIB_FILE}\ngit commit -qm "hook commit" --no-verify`,
    );
    const { wt, cmp } = await measured();
    await assert.rejects(publishReport({ repo, comparisonId: cmp.id }), /hook changed the commit/);
    assert.equal((await git(wt.path, ['rev-parse', 'HEAD'])).trim(), baseCommit);
    await (await import('node:fs/promises')).rm(file);
  });

  test('a post-commit hook that edits the committed report is detected', async () => {
    const mark = path.join(repo, '.git/post-ran-3');
    const file = await hook(
      'post-commit',
      `[ -e "${mark}" ] && exit 0\ntouch "${mark}"\nsed 's/"improved"/"regressed"/' provit-report.json > provit-report.tmp && mv provit-report.tmp provit-report.json\ngit add provit-report.json\ngit commit --amend --no-edit --no-verify -q`,
    );
    const { cmp } = await measured();
    await assert.rejects(publishReport({ repo, comparisonId: cmp.id }), /hook changed the commit/);
    await (await import('node:fs/promises')).rm(file);
  });

  test('a repo that git-ignores the report files still gets them committed', async () => {
    const { wt, cmp } = await measured(async (dir) => {
      await writeFile(path.join(dir, '.gitignore'), 'provit-report*\n');
    });
    await publishReport({ repo, comparisonId: cmp.id });
    const files = (await git(wt.path, ['show', '--name-only', '--format=', 'HEAD'])).trim().split('\n');
    assert.ok(files.includes('provit-report.json') && files.includes('provit-report.md'), files.join(','));
  });

  test('a dangling report symlink cannot make report write outside the worktree', async () => {
    const victim = path.join(await mkdtemp(path.join(os.tmpdir(), 'provit-victim-')), 'notes.md');

    // Present at measure time: refused there.
    const first = await createFixWorktree({ repo, baselineId });
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(first.path, FIB_FILE));
    await symlink(victim, path.join(first.path, 'provit-report.md'));
    await assert.rejects(measureFix({ repo, baselineId, worktree: first.path }), /provit-report\.md already exists/);

    // Planted after measuring: refused when writing.
    const { wt, cmp } = await measured();
    await symlink(victim, path.join(wt.path, 'provit-report.md'));
    await assert.rejects(publishReport({ repo, comparisonId: cmp.id }));
    await assert.rejects(stat(victim), 'nothing was written through the link');
  });

  test('refuses if ignored files appear after measuring', async () => {
    const { wt, cmp } = await measured(async (dir) => {
      await writeFile(path.join(dir, '.gitignore'), 'cache/\n');
    });
    await mkdir(path.join(wt.path, 'cache'));
    await writeFile(path.join(wt.path, 'cache/data.js'), 'export default 1;');
    await assert.rejects(publishReport({ repo, comparisonId: cmp.id }), /git-ignored files/);
  });
});

test('git ignores GIT_INDEX_FILE and friends from the caller, so a hook cannot redirect it to the user index', async () => {
  const repo = await makeScratchRepo();
  const elsewhere = path.join(await mkdtemp(path.join(os.tmpdir(), 'provit-idx-')), 'user-index');
  process.env.GIT_INDEX_FILE = elsewhere;
  try {
    await git(repo, ['add', '-A']);
  } finally {
    delete process.env.GIT_INDEX_FILE;
  }
  await assert.rejects(stat(elsewhere), 'git must not have written the redirected index');
});

test('git ignores GIT_CONFIG_* from `git -c` in the caller', async () => {
  const repo = await makeScratchRepo();
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'provit.leak';
  process.env.GIT_CONFIG_VALUE_0 = 'leaked';
  try {
    await assert.rejects(git(repo, ['config', '--get', 'provit.leak']), 'the value must not reach git');
  } finally {
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
  }
});

test('stale detached worktrees from an interrupted run are swept', async () => {
  const repo = await makeScratchRepo();
  const commit = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  const stale = path.join(repo, '.git/provit/tmp/leftover');
  await mkdir(stale, { recursive: true });
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(stale, old, old);
  await withDetachedWorktree(repo, commit, async () => {});
  await assert.rejects(stat(stale), 'the two-hour-old leftover was removed');
});

test('rankProfile skips frames it cannot attribute instead of failing the scan', () => {
  const root = '/work/checkout';
  const frame = (url: string, functionName: string) => ({ functionName, url, lineNumber: 4 });
  const profile = {
    nodes: [
      { id: 1, callFrame: frame('file:///work/checkout/src/a.js', 'hot') },
      { id: 2, callFrame: frame('file://evil-host/x.js', 'sourceUrlTrick') },
      { id: 3, callFrame: frame('node:internal/modules', 'internal') },
      { id: 4, callFrame: frame('file:///work/checkout/node_modules/dep/i.js', 'dep') },
      { id: 5, callFrame: frame('', '(idle)') },
    ],
    samples: [1, 2, 3, 4, 5, 1],
    timeDeltas: [1000, 1000, 1000, 1000, 9000, 1000],
  };
  const { candidates, totalMs } = rankProfile(profile, root);
  assert.deepEqual(candidates.map((c) => [c.function, c.file, c.line]), [['hot', 'src/a.js', 5]]);
  assert.equal(totalMs, 5, 'five non-idle samples of 1 ms; the 9 ms idle sample is not counted');
});

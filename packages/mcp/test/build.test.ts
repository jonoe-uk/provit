// The bundles in dist/, run as a user would run them: bare node, no tsx, no workspace links.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdtemp, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FIB_FILE, FIXTURES, makeScratchRepo, REACT_FILE, REACT_SPEC, REPO_ROOT } from '../../core/test/helpers.js';

const BUILT_CLI = path.join(REPO_ROOT, 'packages/cli/dist/provit.mjs');
const BUILT_MCP = path.join(REPO_ROOT, 'packages/mcp/dist/provit-mcp.mjs');
// The bundles are run from a copy in a temp directory outside the repo, where no node_modules is
// reachable, so a dependency accidentally left external would fail here instead of on a user's machine.
let CLI = BUILT_CLI;
let MCP = BUILT_MCP;
const clean = () => Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith('NODE_'))) as Record<string, string>;

const node = (file: string, args: string[], cwd: string) =>
  execFileSync(process.execPath, [file, ...args], { cwd, encoding: 'utf8', env: clean(), stdio: ['ignore', 'pipe', 'pipe'] });

describe('built bundles', () => {
  let repo: string;

  before(async () => {
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts/build.mjs')], { cwd: REPO_ROOT, stdio: 'pipe' });
    repo = await makeScratchRepo();
    const out = await realpath(await mkdtemp(path.join(os.tmpdir(), 'provit-dist-')));
    // The layout npm publishes: package.json with dist/ beside it.
    for (const [name, built] of [['cli', BUILT_CLI], ['mcp', BUILT_MCP]] as const) {
      const pkg = path.resolve(path.dirname(built), '..');
      await cp(path.dirname(built), path.join(out, name, 'dist'), { recursive: true });
      await copyFile(path.join(pkg, 'package.json'), path.join(out, name, 'package.json'));
    }
    CLI = path.join(out, 'cli/dist/provit.mjs');
    MCP = path.join(out, 'mcp/dist/provit-mcp.mjs');
  });

  test('each bundle ships with the runner files next to it and a shebang', async () => {
    for (const dir of [path.dirname(CLI), path.dirname(MCP)]) {
      for (const f of ['runner.mjs', 'canonical.mjs', 'react-hook.js', 'react-harness.js']) assert.ok((await stat(path.join(dir, f))).isFile(), `${dir}/${f}`);
    }
    for (const file of [CLI, MCP]) {
      assert.match((await readFile(file, 'utf8')).split('\n')[0]!, /^#!\/usr\/bin\/env node$/);
      assert.ok((await stat(file)).mode & 0o111, `${file} must be executable`);
    }
  });

  test('the package.json bins point at the built files', async () => {
    const cli = JSON.parse(await readFile(path.join(REPO_ROOT, 'packages/cli/package.json'), 'utf8'));
    const mcp = JSON.parse(await readFile(path.join(REPO_ROOT, 'packages/mcp/package.json'), 'utf8'));
    assert.equal(path.resolve(REPO_ROOT, 'packages/cli', cli.bin.provit), BUILT_CLI);
    assert.equal(path.resolve(REPO_ROOT, 'packages/mcp', mcp.bin['provit-mcp']), BUILT_MCP);
  });

  test('built CLI: version, help and the full loop on a real repo, with the runner found beside the bundle', async () => {
    assert.match(node(CLI, ['--version'], repo), /^\d+\.\d+\.\d+/);
    assert.match(node(CLI, ['help'], repo), /measure/);

    const baseline = JSON.parse(node(CLI, ['baseline', '--json'], repo));
    assert.equal(baseline.runs, 10);
    const wt = JSON.parse(node(CLI, ['worktree', '--baseline', baseline.id, '--json'], repo));
    await copyFile(path.join(FIXTURES, 'fib.memoise.js'), path.join(wt.path, FIB_FILE));
    const m = JSON.parse(node(CLI, ['measure', '--baseline', baseline.id, '--worktree', wt.path, '--json'], repo));
    assert.equal(m.accepted, true);
    node(CLI, ['report', '--comparison', m.id], repo);
    assert.match(node(CLI, ['check', path.join(wt.path, 'provit-report.json')], repo), /verdict improved/);
  });

  test('built CLI: a React spec runs from the bundle (esbuild and Chrome are loaded from the repo, not bundled)', async () => {
    const react = await makeScratchRepo('react-list');
    const spec = REACT_SPEC('render-count');
    const baseline = JSON.parse(node(BUILT_CLI, ['baseline', '--spec', spec, '--runs', '3', '--json'], react));
    assert.equal(baseline.metric, 'render-count');
    assert.equal(baseline.median, 515);
    const wt = JSON.parse(node(BUILT_CLI, ['worktree', '--baseline', baseline.id, '--json'], react));
    await copyFile(path.join(FIXTURES, 'react-list.memo.jsx'), path.join(wt.path, REACT_FILE));
    const m = JSON.parse(node(BUILT_CLI, ['measure', '--baseline', baseline.id, '--worktree', wt.path, '--json'], react));
    assert.equal(m.accepted, true);
    assert.match(node(BUILT_CLI, ['report', '--comparison', m.id], react), /Provit-Metric: render-count/);
    assert.match(await readFile(path.join(wt.path, 'provit-report.md'), 'utf8'), /fewer renders/);
    assert.match(node(BUILT_CLI, ['check', path.join(wt.path, 'provit-report.json')], react), /verdict improved/);
  });

  test('built MCP server: lists the five tools over stdio and measures a scratch repo', async () => {
    const client = new Client({ name: 'provit-build-test', version: '0.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP], cwd: repo, env: clean(), stderr: 'pipe' }));
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 5);
      const res = await client.callTool({ name: 'provit_baseline', arguments: {} });
      assert.notEqual(res.isError, true);
      assert.match((res.content as { text: string }[])[0]!.text, /"runs": 10/);
    } finally {
      await client.close();
    }
  });
});

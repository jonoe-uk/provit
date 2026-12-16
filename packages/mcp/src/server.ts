import path from 'node:path';
import {
  commandLine,
  createBaseline,
  createFixWorktree,
  exitFor,
  headline,
  measureFix,
  openPullRequest,
  publishReport,
  resolveSpec,
  scan,
  summaryOfBaseline,
  summaryOfComparison,
} from '@jonoe/provit-core';
import { McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

export interface ProvitServerOptions {
  version: string;
  /**
   * Whether `provit_report` may push the branch and open a pull request. Off unless the person who
   * starts the server turns it on (`--allow-pr` or PROVIT_ALLOW_PR=1). An agent cannot switch it on
   * through a tool argument, so approving `mcp__provit__*` once does not also approve publishing.
   */
  allowPr: boolean;
  /** Where relative `repo` paths resolve from; the process directory by default. */
  cwd?: string;
}

const repoArg = z.string().optional().describe('Path to the git repository. Defaults to the directory the server was started in.');

/** One small JSON object as text, so a tool call costs a few hundred tokens. */
const ok = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const fail = (message: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: message }] });

/** Runs a tool body and turns a thrown error into an MCP error result, never a crash. */
async function guard(body: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await body());
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

export function createProvitServer(opts: ProvitServerOptions): McpServer {
  const cwd = opts.cwd ?? process.cwd();
  const repoOf = (repo?: string) => path.resolve(cwd, repo ?? '.');
  const server = new McpServer(
    { name: 'provit', version: opts.version },
    {
      capabilities: { tools: {} },
      instructions:
        'PROVIT proves a performance fix with before-and-after measurements. Order: provit_scan, provit_baseline, ' +
        'provit_worktree, make ONE fix in the worktree, provit_measure, provit_report. A fix counts only if the ' +
        'verdict is "improved" and outputs matched. Every result includes the CLI command that reproduces it.',
    },
  );

  server.registerTool(
    'provit_scan',
    {
      title: 'Find slow functions',
      description:
        'Profiles one run of the benchmark on the base branch and ranks the repository functions (or, for a React spec, components) by self time. ' +
        'Start here to choose what to fix. Needs a committed provit.bench.json (React apps: one provit.<metric>.bench.json per metric).',
      inputSchema: z.object({
        repo: repoArg,
        spec: z.string().optional().describe('Benchmark spec path in the repo; optional if there is exactly one.'),
        base: z.string().optional().describe('Base ref. Default: main.'),
        top: z.number().int().min(1).max(20).optional().describe('How many candidates to return. Default 5.'),
      }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ repo, spec, base, top }) =>
      guard(async () => {
        const root = repoOf(repo);
        const baseRef = base ?? 'main';
        const specPath = await resolveSpec(root, baseRef, spec);
        const command = commandLine('scan', ['--repo', root, '--spec', specPath, '--base', baseRef, ...(top ? ['--top', String(top)] : [])]);
        return { ...(await scan({ repo: root, specPath, baseRef, top: top ?? 5, command })), command };
      }),
  );

  server.registerTool(
    'provit_baseline',
    {
      title: 'Measure the base branch',
      description:
        'Runs the benchmark 10 times on the base commit, each in a fresh process (React specs: a fresh headless Chrome), and stores the result. ' +
        'Returns a baseline id for provit_worktree and provit_measure. Takes tens of seconds.',
      inputSchema: z.object({
        repo: repoArg,
        spec: z.string().optional().describe('Benchmark spec path; optional if there is exactly one.'),
        base: z.string().optional().describe('Base ref. Default: main.'),
        runs: z.number().int().min(3).max(100).optional().describe('Runs. Default: the spec value (10).'),
      }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ repo, spec, base, runs }) =>
      guard(async () => {
        const root = repoOf(repo);
        const baseRef = base ?? 'main';
        const specPath = await resolveSpec(root, baseRef, spec);
        const command = commandLine('baseline', ['--repo', root, '--spec', specPath, '--base', baseRef, ...(runs ? ['--runs', String(runs)] : [])]);
        return summaryOfBaseline(await createBaseline({ repo: root, specPath, baseRef, runs, command }));
      }),
  );

  server.registerTool(
    'provit_worktree',
    {
      title: 'Create an isolated fix worktree',
      description:
        'Creates a git worktree and a provit/<name> branch from the baseline commit. Make ONE fix there; ' +
        'never edit the main checkout. The benchmark spec is not read from this worktree.',
      inputSchema: z.object({ repo: repoArg, baseline: z.string().describe('Baseline id from provit_baseline.') }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ repo, baseline }) =>
      guard(async () => {
        const root = repoOf(repo);
        const command = commandLine('worktree', ['--repo', root, '--baseline', baseline]);
        return { ...(await createFixWorktree({ repo: root, baselineId: baseline })), command };
      }),
  );

  server.registerTool(
    'provit_measure',
    {
      title: 'Measure the fix',
      description:
        'Measures the fix in the worktree against main, alternating runs of both in the same session, and checks ' +
        'that outputs are identical. Verdict "improved" means at least 5% faster and more than twice the run-to-run noise (an exact count, render-count, improves on any drop). ' +
        'A faster fix whose outputs differ is not accepted. Takes tens of seconds to minutes.',
      inputSchema: z.object({
        repo: repoArg,
        baseline: z.string().describe('Baseline id.'),
        worktree: z.string().describe('Path returned by provit_worktree.'),
      }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ repo, baseline, worktree }) =>
      guard(async () => {
        const root = repoOf(repo);
        const wt = path.resolve(cwd, worktree);
        const command = commandLine('measure', ['--repo', root, '--baseline', baseline, '--worktree', wt]);
        const c = await measureFix({ repo: root, baselineId: baseline, worktree: wt, command });
        return { ...summaryOfComparison(c), exit: exitFor(c.verdict, c.equivalence.equivalent) };
      }),
  );

  server.registerTool(
    'provit_report',
    {
      title: 'Write the proof report and commit it',
      description:
        'Writes provit-report.md and provit-report.json and commits the fix with Provit-* trailers on the fix branch. ' +
        'Pushes nothing. With open_pr it also pushes the branch and opens a pull request whose description is the report, ' +
        'but only if the person running this server allowed that (--allow-pr); otherwise open_pr is refused before anything happens.',
      inputSchema: z.object({
        repo: repoArg,
        comparison: z.string().describe('Comparison id from provit_measure.'),
        open_pr: z.boolean().optional().describe('Push the branch and open a PR. Default false. Needs the server started with --allow-pr.'),
        draft: z.boolean().optional().describe('Open the PR as a draft.'),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    ({ repo, comparison, open_pr, draft }) =>
      guard(async () => {
        if (open_pr && !opts.allowPr) {
          throw new Error(
            'open_pr is not allowed: this server was started without --allow-pr (or PROVIT_ALLOW_PR=1). ' +
              `Nothing was done. Call provit_report without open_pr, then ask the user to run: ${commandLine('pr', ['--comparison', comparison])}`,
          );
        }
        const root = repoOf(repo);
        const command = commandLine('report', ['--repo', root, '--comparison', comparison]);
        const p = await publishReport({ repo: root, comparisonId: comparison });
        const out: Record<string, unknown> = {
          commit: p.commit,
          committed: p.committed,
          headline: headline(p.comparison),
          verdict: p.comparison.verdict,
          accepted: p.comparison.accepted,
          equivalent: p.comparison.equivalence.equivalent,
          branch: p.comparison.branch,
          trailers: p.trailers,
          exit: exitFor(p.comparison.verdict, p.comparison.equivalence.equivalent),
          command,
        };
        if (open_pr) {
          const prCommand = commandLine('pr', ['--repo', root, '--comparison', comparison, ...(draft ? ['--draft'] : [])]);
          try {
            out.pullRequest = await openPullRequest({ repo: root, comparisonId: comparison, draft });
          } catch (err) {
            throw new Error(`The report was committed (${p.commit.slice(0, 7)} on ${p.comparison.branch}) but the PR step failed: ${(err as Error).message}`);
          }
          out.prCommand = prCommand;
        } else {
          out.next = `To open a pull request: ${commandLine('pr', ['--repo', root, '--comparison', comparison])}`;
        }
        return out;
      }),
  );

  return server;
}

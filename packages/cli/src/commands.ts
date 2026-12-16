import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createBaseline,
  createFixWorktree,
  exitFor,
  formatMetric,
  type Metric,
  resolveSpec,
  headline,
  loadRecord,
  measureFix,
  openPullRequest,
  publishReport,
  verifyReportInGit,
  scan,
  summaryOfBaseline,
  summaryOfComparison,
} from '@jonoe/provit-core';
import { EXIT, parse, UsageError, type Io } from './cli.js';

export { exitFor };

export type Command = (args: string[], io: Io, command: string) => Promise<number>;

const common = {
  repo: { type: 'string' },
  json: { type: 'boolean', default: false },
} as const;

const ms = (n: number) => (n < 10 ? `${n.toFixed(2)} ms` : `${n.toFixed(1)} ms`);
const pct = (n: number) => `${n > 0 ? '+' : n < 0 ? '-' : ''}${Math.abs(n * 100).toFixed(1)}%`;
const need = <T>(value: T | undefined, flag: string): T => {
  if (value === undefined) throw new UsageError(`missing ${flag}`);
  return value;
};
const repoOf = (io: Io, repo?: string) => path.resolve(io.cwd, repo ?? '.');
const runsOf = (text?: string) => {
  if (text === undefined) return undefined;
  const n = Number(text);
  if (!Number.isInteger(n)) throw new UsageError(`--runs must be a whole number, got "${text}"`);
  return n;
};

/** Uses --spec, or the only benchmark spec committed on the base ref. */
async function specFor(repo: string, base: string, given?: string): Promise<string> {
  try {
    return await resolveSpec(repo, base, given);
  } catch (err) {
    throw new UsageError((err as Error).message.replace('pass the spec path', 'pass --spec <path>'));
  }
}

/** The exact command, so a person can run it again. */
const ran = (command: string) => `\nRan: ${command}\n`;

const progress = (io: Io, label?: string) => (i: { side?: 'base' | 'fix'; run: number; of: number; value: number; metric: Metric }) =>
  io.err(`  ${label ?? (i.side === 'base' ? 'main  ' : 'fix   ')} ${String(i.run).padStart(2)}/${i.of}  ${formatMetric(i.metric, i.value)}\n`);

const scanCommand: Command = async (args, io, command) => {
  const { values } = parse(args, {
    ...common,
    spec: { type: 'string' },
    base: { type: 'string', default: 'main' },
    top: { type: 'string', default: '5' },
  });
  const top = Number(values.top);
  if (!Number.isInteger(top) || top < 1) throw new UsageError(`--top must be a whole number from 1, got "${values.top}"`);
  const repo = repoOf(io, values.repo);
  const specPath = await specFor(repo, values.base!, values.spec);
  const result = await scan({ repo, specPath, baseRef: values.base, top, command });
  if (values.json) {
    io.out(`${JSON.stringify(result, null, 2)}\n`);
    return EXIT.accepted;
  }
  io.out(`Profiled one run of ${specPath} on ${result.baseRef} (${result.baseCommit.slice(0, 7)}), ${ms(result.totalMs)} ${result.candidates[0]?.renders === undefined ? 'sampled' : 'of component render time'}.\n`);
  if (result.candidates.length === 0) io.out('No functions from this repository showed up in the profile.\n');
  for (const c of result.candidates) {
    io.out(`  ${c.rank}  ${c.function}  ${c.file}:${c.line}  ${ms(c.selfMs)} self, ${c.selfPct.toFixed(1)}% of the run${c.renders === undefined ? '' : `, ${c.renders} render${c.renders === 1 ? '' : 's'}`}\n`);
  }
  io.out(`\nNext: provit baseline --spec ${specPath}\n${ran(command)}`);
  return EXIT.accepted;
};

const baselineCommand: Command = async (args, io, command) => {
  const { values } = parse(args, {
    ...common,
    spec: { type: 'string' },
    base: { type: 'string', default: 'main' },
    runs: { type: 'string' },
  });
  const runs = runsOf(values.runs); // check flags before any git work
  const repo = repoOf(io, values.repo);
  const specPath = await specFor(repo, values.base!, values.spec);
  const b = await createBaseline({
    repo,
    specPath,
    baseRef: values.base,
    runs,
    command,
    onRun: progress(io, 'before'),
  });
  if (values.json) {
    io.out(`${JSON.stringify(summaryOfBaseline(b), null, 2)}\n`);
    return EXIT.accepted;
  }
  const fmt = (n: number) => formatMetric(b.spec.metric, n);
  io.out(`Baseline ${b.id}\n  ${b.spec.metric} median ${fmt(b.summary.median)}, noise ${fmt(b.summary.noise)}, ${b.summary.n} runs, ${b.baseRef} at ${b.baseCommit.slice(0, 7)}\n`);
  for (const w of b.warnings) io.out(`  warning: ${w}\n`);
  io.out(`\nNext: provit worktree --baseline ${b.id}\n${ran(command)}`);
  return EXIT.accepted;
};

const worktreeCommand: Command = async (args, io, command) => {
  const { values } = parse(args, { ...common, baseline: { type: 'string' } });
  const baselineId = need(values.baseline, '--baseline <id>');
  const wt = await createFixWorktree({ repo: repoOf(io, values.repo), baselineId });
  if (values.json) {
    io.out(`${JSON.stringify({ ...wt, command }, null, 2)}\n`);
    return EXIT.accepted;
  }
  io.out(`Worktree ${wt.path}\nBranch   ${wt.branch}\n\nMake one fix there, then: provit measure --baseline ${baselineId} --worktree ${wt.path}\n${ran(command)}`);
  return EXIT.accepted;
};

const measureCommand: Command = async (args, io, command) => {
  const { values } = parse(args, { ...common, baseline: { type: 'string' }, worktree: { type: 'string' } });
  const c = await measureFix({
    repo: repoOf(io, values.repo),
    baselineId: need(values.baseline, '--baseline <id>'),
    worktree: path.resolve(io.cwd, need(values.worktree, '--worktree <path>')),
    command,
    onRun: progress(io),
  });
  const code = exitFor(c.verdict, c.equivalence.equivalent);
  if (values.json) {
    io.out(`${JSON.stringify(summaryOfComparison(c), null, 2)}\n`);
    return code;
  }
  io.out(`${headline(c)}\n`);
  io.out(`  verdict ${c.verdict}, change ${pct(c.stats.changePct)}, noise ${formatMetric(c.metric, c.stats.noise)}, p = ${c.stats.mannWhitneyP.toFixed(4)}\n`);
  io.out(`  outputs ${c.equivalence.equivalent ? 'matched' : 'DID NOT match'} on ${c.equivalence.checked} inputs\n`);
  for (const m of c.equivalence.mismatches) io.out(`    input ${m.index}: expected ${m.expected}, got ${m.actual}\n`);
  for (const w of c.warnings) io.out(`  warning: ${w}\n`);
  io.out(`  comparison ${c.id}\n\nNext: provit report --comparison ${c.id}\n${ran(command)}`);
  return code;
};

const reportCommand: Command = async (args, io, command) => {
  const { values } = parse(args, { ...common, comparison: { type: 'string' } });
  const p = await publishReport({
    repo: repoOf(io, values.repo),
    comparisonId: need(values.comparison, '--comparison <id>'),
  });
  // Same exit codes as measure, so `provit report && ...` never treats a regressed fix as accepted.
  const code = exitFor(p.comparison.verdict, p.comparison.equivalence.equivalent);
  if (values.json) {
    io.out(`${JSON.stringify({ commit: p.commit, committed: p.committed, verdict: p.comparison.verdict, markdown: p.markdownPath, json: p.jsonPath, trailers: p.trailers, command }, null, 2)}\n`);
    return code;
  }
  io.out(`${p.committed ? 'Committed' : 'Already committed'} ${p.commit.slice(0, 7)} on ${p.comparison.branch}\n`);
  io.out(`  ${p.markdownPath}\n  ${p.jsonPath}\n`);
  for (const [k, v] of Object.entries(p.trailers)) io.out(`  ${k}: ${v}\n`);
  io.out(`\nNothing was pushed. To open a pull request: provit pr --comparison ${p.comparison.id}\n${ran(command)}`);
  return code;
};

const prCommand: Command = async (args, io, command) => {
  const { values } = parse(args, {
    ...common,
    comparison: { type: 'string' },
    remote: { type: 'string', default: 'origin' },
    draft: { type: 'boolean', default: false },
  });
  const pr = await openPullRequest({
    repo: repoOf(io, values.repo),
    comparisonId: need(values.comparison, '--comparison <id>'),
    remote: values.remote,
    draft: values.draft,
  });
  if (values.json) {
    io.out(`${JSON.stringify({ ...pr, command }, null, 2)}\n`);
    return EXIT.accepted;
  }
  io.out(`Pushed ${pr.branch} to ${pr.remote} and opened a pull request against ${pr.base}\n  ${pr.url}\n${ran(command)}`);
  return EXIT.accepted;
};

/** The fields a report written by `provit report` always has. A hand-made file with two of them is not a report. */
function readReport(file: string, text: string) {
  let r: Record<string, any>;
  try {
    r = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const verdict = r?.verdict;
  const equivalent = r?.equivalence?.equivalent;
  const wellFormed =
    typeof r?.id === 'string' && /^cmp-\d{14}-[0-9a-f]{4}$/.test(r.id) &&
    ['improved', 'no-clear-change', 'regressed'].includes(verdict) &&
    typeof equivalent === 'boolean' &&
    typeof r.accepted === 'boolean' &&
    typeof r.baseCommit === 'string' && typeof r.diffHash === 'string' &&
    typeof r.stats?.changePct === 'number' && typeof r.stats?.before?.n === 'number';
  if (!wellFormed) throw new Error(`${file} is not a PROVIT report written by "provit report"`);
  if (r.accepted !== (verdict === 'improved' && equivalent)) {
    throw new Error(`${file} is inconsistent: accepted is ${r.accepted} but verdict is ${verdict} and outputs ${equivalent ? 'matched' : 'differ'}`);
  }
  return { verdict: verdict as string, equivalent: equivalent as boolean };
}

const checkCommand: Command = async (args, io, command) => {
  const { values, positionals } = parse(args, { ...common, 'file-only': { type: 'boolean', default: false }, 'no-record': { type: 'boolean', default: false } });
  if (positionals.length !== 1) throw new UsageError('check takes exactly one <provit-report.json>');
  const file = path.resolve(io.cwd, positionals[0]!);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${file}: ${(err as Error).message}`);
  }
  const { verdict, equivalent } = readReport(file, text);
  let checked: 'record' | 'git' | 'file' = 'file';
  const note = (c: string) =>
    c === 'git'
      ? 'note: no local measurement record, so this shows the report, commit and code agree, not that the numbers were measured here\n'
      : 'note: --file-only, so only the file was checked\n';
  if (!values['file-only']) {
    // The default: the report must also agree with the commit and the code in git. A file that merely
    // has the right fields is not evidence.
    const git = await verifyReportInGit(file, { requireRecord: !values['no-record'] });
    if (!git.ok) {
      throw new Error(`${file} does not check out against git:\n  ${git.problems.join('\n  ')}\n(--file-only checks the file alone; --no-record accepts a report measured on another machine)`);
    }
    checked = git.crossChecked ? 'record' : 'git';
  }
  const code = exitFor(verdict, equivalent);
  if (values.json) io.out(`${JSON.stringify({ verdict, equivalent, exit: code, git: checked, command })}\n`);
  else io.out(`verdict ${verdict}, outputs ${equivalent ? 'matched' : 'differ'}: exit ${code}\n${checked === 'record' ? '' : note(checked)}${ran(command)}`);
  return code;
};

export const commands: Record<string, Command> = {
  scan: scanCommand,
  baseline: baselineCommand,
  worktree: worktreeCommand,
  measure: measureCommand,
  report: reportCommand,
  pr: prCommand,
  check: checkCommand,
};

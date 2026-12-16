import { formatMetric, METRICS } from '../metrics.js';
import type { ComparisonRecord } from '../types.js';

const pct = (n: number) => `${n > 0 ? '+' : n < 0 ? '-' : ''}${Math.abs(n * 100).toFixed(1)}%`;
const mark = (ok: boolean) => (ok ? 'pass' : 'fail');

export function headline(c: ComparisonRecord): string {
  const fmt = (n: number) => formatMetric(c.metric, n);
  const change = pct(c.stats.changePct);
  if (!c.equivalence.equivalent) return `${c.specName}: outputs changed, so this is not a valid fix (${change} median)`;
  const { better, worse, kind } = { ...METRICS[c.metric], kind: METRICS[c.metric].kind };
  const verb = kind === 'count' ? 'has' : 'is';
  const size = `${Math.abs(c.stats.changePct * 100).toFixed(1)}%`;
  const medians = `median ${fmt(c.stats.before.median)} to ${fmt(c.stats.after.median)}`;
  switch (c.verdict) {
    case 'improved':
      return `${c.specName} ${verb} ${size} ${better} (${medians})`;
    case 'regressed':
      return `${c.specName} ${verb} ${size} ${worse} (${medians})`;
    default:
      return `${c.specName}: no clear change (${change} median)`;
  }
}

/** The proof report, as markdown. Becomes the PR description in a later slice. */
export function renderReport(c: ComparisonRecord, opts: { verifierNote?: string } = {}): string {
  const { stats } = c;
  const ms = (n: number) => formatMetric(c.metric, n);
  const exact = METRICS[c.metric].kind === 'count';
  const lines: string[] = [];
  const push = (...l: string[]) => lines.push(...l);

  push(`# PROVIT proof: ${headline(c)}`, '');
  push(`**Verdict: ${c.verdict}.** Outputs ${c.equivalence.equivalent ? 'matched' : 'did NOT match'} the original on ${c.equivalence.checked} input${c.equivalence.checked === 1 ? '' : 's'}.`, '');

  push('## Change', '');
  push(`Branch \`${c.branch}\`, ${c.diff.files.length} file${c.diff.files.length === 1 ? '' : 's'}, +${c.diff.added} -${c.diff.removed} lines, based on \`${c.baseCommit.slice(0, 10)}\`.`, '');
  for (const f of c.diff.files) push(`- \`${f.path}\` (+${f.added} -${f.removed})`);
  push('');

  push('## Measurements', '');
  push('Main and the fix were measured in alternating runs in the same session, so drift hits both alike.', '');
  push('| Metric | Before | After | Change |', '| --- | --- | --- | --- |');
  push(`| Median | ${ms(stats.before.median)} | ${ms(stats.after.median)} | ${pct(stats.changePct)} |`);
  push(`| Noise (scaled MAD) | ${ms(stats.before.noise)} | ${ms(stats.after.noise)} | |`);
  push(`| Range | ${ms(stats.before.min)} to ${ms(stats.before.max)} | ${ms(stats.after.min)} to ${ms(stats.after.max)} | |`);
  push(`| Runs | ${stats.before.n} | ${stats.after.n} | |`, '');

  push('## Verdict', '');
  if (exact) {
    // An exact count has no run-to-run noise to measure against: any drop counts.
    push(`- Exact count (no noise, no minimum gain): any drop counts. ${mark(c.verdict === 'improved')}, change ${stats.delta > 0 ? '+' : stats.delta < 0 ? '-' : ''}${ms(Math.abs(stats.delta))}`);
  } else {
    push(`- Minimum gain (at least 5%): ${mark(stats.passMinGain)}, change ${pct(stats.changePct)}`);
    push(`- Beyond noise (more than 2x the larger noise, ${ms(2 * stats.noise)}): ${mark(stats.passNoise)}, change ${ms(Math.abs(stats.delta))}`);
  }
  push(`- Mann-Whitney U (supporting evidence, not a gate): p = ${stats.mannWhitneyP < 0.0001 ? '<0.0001' : stats.mannWhitneyP.toFixed(4)}`);
  push(`- Output equivalence: ${mark(c.equivalence.equivalent)}, ${c.equivalence.checked - c.equivalence.mismatches.length} of ${c.equivalence.checked} inputs matched`);
  for (const m of c.equivalence.mismatches) push(`  - input ${m.index}: expected \`${m.expected}\`, got \`${m.actual}\``);
  push('');

  push('## Reproduce', '');
  if (c.baselineCommand || c.command) {
    if (c.baselineCommand) push(`Baseline: \`${c.baselineCommand}\``, '');
    if (c.command) push(`Measure: \`${c.command}\``, '');
  } else {
    push('(commands not recorded)', '');
  }
  push(`Node ${c.env.node}, ${c.env.platform}/${c.env.arch}, ${c.env.cpuModel} x${c.env.cpuCount} (hardware ${c.env.hardware}), build mode ${c.env.buildMode}.`);
  push(`Baseline \`${c.baselineId}\`, comparison \`${c.id}\`, benchmark spec \`${c.specPath}\` read from the base commit.`, '');
  if (c.warnings.length > 0) {
    push('## Warnings', '');
    for (const w of c.warnings) push(`- ${w}`);
    push('');
  }

  push('## Verifier note', '');
  push(opts.verifierNote ?? 'Not run. The independent verifier arrives with the Claude Code plugin.', '');
  return lines.join('\n');
}

/** The same data for CI, so a pipeline can fail a PR whose verdict is "regressed". */
export function renderReportJson(c: ComparisonRecord): string {
  return `${JSON.stringify({ headline: headline(c), ...c }, null, 2)}\n`;
}

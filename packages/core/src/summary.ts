import { headline } from './report/index.js';
import type { BaselineRecord, ComparisonRecord } from './types.js';

/**
 * Small views of the records, shared by the CLI (--json) and the MCP server. No raw samples:
 * a tool response should cost a few hundred tokens, not thousands.
 */
export function summaryOfBaseline(b: BaselineRecord) {
  return {
    id: b.id,
    metric: b.spec.metric,
    specPath: b.specPath,
    baseRef: b.baseRef,
    baseCommit: b.baseCommit,
    median: b.summary.median,
    noise: b.summary.noise,
    runs: b.summary.n,
    warnings: b.warnings,
    command: b.command,
  };
}

export function summaryOfComparison(c: ComparisonRecord) {
  return {
    id: c.id,
    metric: c.metric,
    headline: headline(c),
    verdict: c.verdict,
    accepted: c.accepted,
    equivalent: c.equivalence.equivalent,
    mismatches: c.equivalence.mismatches,
    changePct: c.stats.changePct,
    before: { median: c.stats.before.median, noise: c.stats.before.noise, runs: c.stats.before.n },
    after: { median: c.stats.after.median, noise: c.stats.after.noise, runs: c.stats.after.n },
    mannWhitneyP: c.stats.mannWhitneyP,
    branch: c.branch,
    warnings: c.warnings,
    command: c.command,
  };
}

export const EXIT_CODES = { accepted: 0, failed: 1, error: 2, noChange: 3 } as const;

/** 0 accepted, 1 regressed or outputs differ, 3 no clear change. Same rule for CLI exit codes and MCP results. */
export function exitFor(verdict: string, equivalent: boolean): number {
  if (!equivalent || verdict === 'regressed') return EXIT_CODES.failed;
  return verdict === 'improved' ? EXIT_CODES.accepted : EXIT_CODES.noChange;
}

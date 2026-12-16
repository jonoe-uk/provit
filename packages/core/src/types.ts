import type { BenchSpec } from './bench/spec.js';
import type { ComparisonStats, Summary, Verdict } from './compare/index.js';
import type { Environment } from './env.js';
import type { Equivalence } from './equivalence.js';
import type { DiffSummary } from './git/index.js';

export interface BaselineRecord {
  id: string;
  createdAt: string;
  repo: string;
  baseRef: string;
  /** The commit the spec was read from and the baseline measured at. */
  baseCommit: string;
  specPath: string;
  /** sha256 of the spec file as committed on the base. */
  specHash: string;
  spec: BenchSpec;
  env: Environment;
  samples: number[];
  summary: Summary;
  digests: string[];
  previews: string[];
  warnings: string[];
  command?: string;
}

export interface ComparisonRecord {
  id: string;
  createdAt: string;
  baselineId: string;
  baseCommit: string;
  specPath: string;
  specName: string;
  worktree: string;
  branch: string;
  metric: BenchSpec['metric'];
  stats: ComparisonStats;
  verdict: Verdict;
  /** Fresh runs of main, alternating with the fix runs in the same session. */
  beforeSamples: number[];
  afterSamples: number[];
  /** The earlier baseline's runs, kept for the drift check only. */
  baselineSamples: number[];
  equivalence: Equivalence;
  /** Improved, and outputs matched. The only state that earns a report and a PR. */
  accepted: boolean;
  diff: DiffSummary;
  /** Fingerprint of the measured change; the report refuses to describe different code. */
  diffHash: string;
  env: Environment;
  baselineEnv: Environment;
  warnings: string[];
  /** The command that took the baseline, and the one that measured the fix. */
  baselineCommand?: string;
  command?: string;
}

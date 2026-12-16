export { createBaseline, createFixWorktree, type BaselineOptions } from './baseline.js';
export { measureFix, MeasureRefused, type MeasureOptions } from './measure.js';
export { headline, renderReport, renderReportJson } from './report/index.js';
export { compareSamples, RULES, type ComparisonStats, type Verdict } from './compare/index.js';
export { checkEquivalence, type Equivalence } from './equivalence.js';
export { parseSpec, BenchSpecSchema, runBenchmark, NonDeterministicError, BenchError, type BenchSpec } from './bench/index.js';
export { captureEnvironment, environmentMismatches, type Environment } from './env.js';
export { MAX_ATTEMPTS, type Fixer, type FixRequest, type FixResult } from './fixer/index.js';
export type { BaselineRecord, ComparisonRecord } from './types.js';

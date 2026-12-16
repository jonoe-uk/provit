import type { MetricKind } from './compare/index.js';

/**
 * Every metric a benchmark spec can measure. `kind` picks the rule for "improved": a time needs at
 * least 5% and more than 2x the run-to-run noise, an exact count has no noise and any drop counts.
 */
export const METRICS = {
  'time-ms': { kind: 'time', better: 'faster', worse: 'slower' },
  'render-time': { kind: 'time', better: 'faster', worse: 'slower' },
  'interaction-latency': { kind: 'time', better: 'faster', worse: 'slower' },
  'render-count': { kind: 'count', better: 'fewer renders', worse: 'more renders' },
} as const satisfies Record<string, { kind: MetricKind; better: string; worse: string }>;

export type Metric = keyof typeof METRICS;
export const REACT_METRICS = ['render-time', 'render-count', 'interaction-latency'] as const;

export const metricKind = (metric: Metric): MetricKind => METRICS[metric].kind;

/** A value of the metric as text: "12.3 ms" or "400 renders". */
export function formatMetric(metric: Metric, value: number): string {
  if (METRICS[metric].kind === 'count') {
    const n = Math.round(value);
    return `${n} render${n === 1 ? '' : 's'}`;
  }
  return `${value < 10 ? value.toFixed(2) : value.toFixed(1)} ms`;
}

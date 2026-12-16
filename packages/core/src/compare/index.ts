import { mannWhitneyU, summarise, type Summary } from './stats.js';

export { median, noise, summarise, mannWhitneyU, type Summary } from './stats.js';

/**
 * The rule for "improved" (decision 3): BOTH must pass, on the median of the runs.
 *   1. at least 5% faster, and
 *   2. the gain is more than 2x the run-to-run noise (the larger of the two sides' scaled MAD).
 * Exact counts, such as re-renders, have no noise: any drop counts.
 * The same rule, mirrored, decides "regressed".
 */
export const RULES = { minGain: 0.05, noiseMultiple: 2 } as const;

export type Verdict = 'improved' | 'no-clear-change' | 'regressed';
export type MetricKind = 'time' | 'count';

export interface ComparisonStats {
  kind: MetricKind;
  before: Summary;
  after: Summary;
  /** after.median - before.median. Negative means the metric went down (faster). */
  delta: number;
  /** delta / before.median. Negative means faster. */
  changePct: number;
  /** max(before.noise, after.noise). */
  noise: number;
  /** |changePct| >= minGain. */
  passMinGain: boolean;
  /** |delta| > noiseMultiple * noise. */
  passNoise: boolean;
  mannWhitneyP: number;
  verdict: Verdict;
}

export function compareSamples(
  before: readonly number[],
  after: readonly number[],
  kind: MetricKind = 'time',
): ComparisonStats {
  const b = summarise(before);
  const a = summarise(after);
  if (kind === 'time' && b.median <= 0) throw new RangeError('baseline median must be above zero');

  const delta = a.median - b.median;
  // A count can start at zero; a percentage of zero is undefined (and not representable in the JSON report), so call it 100%.
  const changePct = b.median === 0 ? Math.sign(delta) : delta / b.median;
  const pooledNoise = Math.max(b.noise, a.noise);
  const passMinGain = Math.abs(changePct) >= RULES.minGain;
  const passNoise = Math.abs(delta) > RULES.noiseMultiple * pooledNoise;

  let verdict: Verdict = 'no-clear-change';
  if (kind === 'count') {
    if (delta < 0) verdict = 'improved';
    else if (delta > 0) verdict = 'regressed';
  } else if (passMinGain && passNoise) {
    verdict = delta < 0 ? 'improved' : 'regressed';
  }

  return {
    kind,
    before: b,
    after: a,
    delta,
    changePct,
    noise: pooledNoise,
    passMinGain: kind === 'count' ? delta !== 0 : passMinGain,
    passNoise: kind === 'count' ? delta !== 0 : passNoise,
    mannWhitneyP: mannWhitneyU(before, after).p,
    verdict,
  };
}

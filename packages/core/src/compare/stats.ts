export function median(xs: readonly number[]): number {
  if (xs.length === 0) throw new RangeError('median of an empty sample');
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Scales the median absolute deviation to match a standard deviation for normal data. */
export const MAD_SCALE = 1.4826;

/**
 * Run-to-run noise: scaled median absolute deviation. Unlike the standard deviation, one stray
 * run (a GC pause, a background job) barely moves it.
 */
export function noise(xs: readonly number[]): number {
  const m = median(xs);
  return MAD_SCALE * median(xs.map((x) => Math.abs(x - m)));
}

export interface Summary {
  n: number;
  median: number;
  /** Scaled MAD, in the same unit as the samples. */
  noise: number;
  min: number;
  max: number;
}

export function summarise(xs: readonly number[]): Summary {
  return { n: xs.length, median: median(xs), noise: noise(xs), min: Math.min(...xs), max: Math.max(...xs) };
}

/** Complementary error function, fractional error below 1.2e-7 (Numerical Recipes, erfcc). */
export function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? r : 2 - r;
}

export interface MannWhitney {
  u: number;
  z: number;
  /** Two-sided, normal approximation with tie and continuity correction. */
  p: number;
}

/**
 * Mann-Whitney U test. Supporting evidence in the proof report, not a gate: the gate is the
 * minimum gain plus the 2x noise rule. With 10 runs a side the normal approximation is close
 * enough for a reported p-value.
 */
export function mannWhitneyU(a: readonly number[], b: readonly number[]): MannWhitney {
  const n1 = a.length;
  const n2 = b.length;
  if (n1 === 0 || n2 === 0) throw new RangeError('Mann-Whitney U needs two non-empty samples');
  const N = n1 + n2;

  const all = [...a.map((v) => ({ v, side: 0 })), ...b.map((v) => ({ v, side: 1 }))].sort((x, y) => x.v - y.v);
  const ranks = new Array<number>(N);
  let tieTerm = 0;
  for (let i = 0; i < N; ) {
    let j = i;
    while (j + 1 < N && all[j + 1]!.v === all[i]!.v) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[k] = avg;
    const t = j - i + 1;
    tieTerm += t ** 3 - t;
    i = j + 1;
  }

  let r1 = 0;
  all.forEach((item, idx) => {
    if (item.side === 0) r1 += ranks[idx]!;
  });
  const u1 = r1 - (n1 * (n1 + 1)) / 2;
  const u = Math.min(u1, n1 * n2 - u1);

  const mean = (n1 * n2) / 2;
  const variance = ((n1 * n2) / 12) * (N + 1 - tieTerm / (N * (N - 1)));
  if (variance <= 0) return { u, z: 0, p: 1 };
  const z = Math.max(0, Math.abs(u - mean) - 0.5) / Math.sqrt(variance);
  return { u, z, p: Math.min(1, erfc(z / Math.SQRT2)) };
}

export interface OutputSet {
  digests: readonly string[];
  previews: readonly string[];
}

export interface Mismatch {
  /** Index into the spec's `inputs`. */
  index: number;
  expected: string;
  actual: string;
}

export interface Equivalence {
  equivalent: boolean;
  /** How many inputs were compared. */
  checked: number;
  mismatches: Mismatch[];
}

/**
 * Differential check: the same inputs went through the original and the fixed code, and every
 * output must match. A faster function that returns something different is a bug, not a fix.
 */
export function checkEquivalence(expected: OutputSet, actual: OutputSet): Equivalence {
  const checked = Math.max(expected.digests.length, actual.digests.length);
  const mismatches: Mismatch[] = [];
  for (let index = 0; index < checked; index++) {
    if (expected.digests[index] !== actual.digests[index]) {
      mismatches.push({
        index,
        expected: expected.previews[index] ?? '(missing)',
        actual: actual.previews[index] ?? '(missing)',
      });
    }
  }
  return { equivalent: mismatches.length === 0, checked, mismatches };
}

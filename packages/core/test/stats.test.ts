import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareSamples } from '../src/compare/index.js';
import { erfc, mannWhitneyU, median, noise } from '../src/compare/stats.js';

const near = (actual: number, expected: number, tol: number) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${actual} not within ${tol} of ${expected}`);

test('median handles odd, even and unsorted input', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.throws(() => median([]), RangeError);
});

test('noise ignores a single outlier run', () => {
  const clean = [10, 10.1, 9.9, 10, 10.2, 9.8, 10, 10.1, 9.9, 10];
  const withSpike = [...clean.slice(0, 9), 40];
  near(noise(withSpike), noise(clean), 0.1);
});

test('erfc matches known values', () => {
  near(erfc(0), 1, 1e-7);
  near(erfc(1), 0.157299, 1e-6);
  near(erfc(-1), 1.842701, 1e-6);
});

test('Mann-Whitney reproduces the prototype p-value for 8 vs 8 fully separated runs', () => {
  const before = [100, 101, 102, 103, 104, 105, 106, 107];
  const after = [50, 51, 52, 53, 54, 55, 56, 57];
  const { u, p } = mannWhitneyU(before, after);
  assert.equal(u, 0);
  near(p, 0.0009, 0.0001); // the showcase's "p = 0.0009" is exactly this case
});

test('Mann-Whitney gives p = 1 for identical samples and handles ties', () => {
  assert.equal(mannWhitneyU([5, 5, 5, 5], [5, 5, 5, 5]).p, 1);
  const { p } = mannWhitneyU([1, 2, 2, 3, 3, 3], [1, 2, 2, 3, 3, 3]);
  assert.ok(p > 0.9);
});

const around = (centre: number, spread: number, n = 10) =>
  Array.from({ length: n }, (_, i) => centre + ((i % 5) - 2) * spread);

test('improved needs both 5% and more than 2x noise', () => {
  const s = compareSamples(around(100, 0.5), around(80, 0.5));
  assert.equal(s.verdict, 'improved');
  assert.ok(s.passMinGain && s.passNoise);
  near(s.changePct, -0.2, 0.001);
});

test('a real but small gain (under 5%) is no clear change', () => {
  const s = compareSamples(around(100, 0.1), around(97, 0.1));
  assert.equal(s.passNoise, true);
  assert.equal(s.passMinGain, false);
  assert.equal(s.verdict, 'no-clear-change');
});

test('a big apparent gain inside the noise is no clear change', () => {
  const s = compareSamples(around(100, 12), around(90, 12));
  assert.equal(s.passMinGain, true);
  assert.equal(s.passNoise, false);
  assert.equal(s.verdict, 'no-clear-change');
});

test('regressed mirrors improved', () => {
  assert.equal(compareSamples(around(100, 0.5), around(130, 0.5)).verdict, 'regressed');
});

test('exact counts: any drop counts, any rise regresses', () => {
  assert.equal(compareSamples([12, 12, 12], [11, 11, 11], 'count').verdict, 'improved');
  assert.equal(compareSamples([12, 12, 12], [13, 13, 13], 'count').verdict, 'regressed');
  assert.equal(compareSamples([12, 12, 12], [12, 12, 12], 'count').verdict, 'no-clear-change');
});

test('zero noise on both sides still needs the 5% gain', () => {
  assert.equal(compareSamples([100, 100, 100], [99, 99, 99]).verdict, 'no-clear-change');
  assert.equal(compareSamples([100, 100, 100], [90, 90, 90]).verdict, 'improved');
});

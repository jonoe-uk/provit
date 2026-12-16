import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalise, digest } from '../src/bench/canonical.mjs';
import { checkEquivalence } from '../src/equivalence.js';

test('object key order does not matter, value types do', () => {
  assert.equal(digest({ a: 1, b: [1, 2] }), digest({ b: [1, 2], a: 1 }));
  assert.notEqual(digest(1), digest('1'));
  assert.notEqual(digest([1, 2]), digest([2, 1]));
  assert.notEqual(digest(0), digest(-0));
});

test('NaN, bigint, undefined and null are distinguishable and stable', () => {
  assert.equal(digest(NaN), digest(NaN));
  assert.notEqual(digest(null), digest(undefined));
  assert.notEqual(digest(1n), digest(1));
});

test('Map and Set ignore insertion order', () => {
  assert.equal(digest(new Set([1, 2, 3])), digest(new Set([3, 2, 1])));
  assert.equal(
    digest(new Map([['a', 1], ['b', 2]])),
    digest(new Map([['b', 2], ['a', 1]])),
  );
});

test('circular structures do not hang', () => {
  const a: Record<string, unknown> = { name: 'a' };
  a.self = a;
  assert.match(canonicalise(a), /circular/);
});

test('shared (non-circular) references are not mistaken for cycles', () => {
  const shared = { x: 1 };
  assert.doesNotMatch(canonicalise([shared, shared]), /circular/);
});

test('checkEquivalence reports which input differs', () => {
  const ok = { digests: ['a', 'b'], previews: ['1', '2'] };
  assert.equal(checkEquivalence(ok, ok).equivalent, true);

  const bad = { digests: ['a', 'x'], previews: ['1', '3'] };
  const result = checkEquivalence(ok, bad);
  assert.equal(result.equivalent, false);
  assert.deepEqual(result.mismatches, [{ index: 1, expected: '2', actual: '3' }]);
});

test('a different number of outputs is a mismatch', () => {
  const result = checkEquivalence(
    { digests: ['a', 'b'], previews: ['1', '2'] },
    { digests: ['a'], previews: ['1'] },
  );
  assert.equal(result.equivalent, false);
  assert.equal(result.checked, 2);
});

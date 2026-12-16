// A valid fix: memoise. Same outputs, far less work.
const memo = new Map();

export function fib(n) {
  if (n < 2) return n;
  const hit = memo.get(n);
  if (hit !== undefined) return hit;
  const value = fib(n - 1) + fib(n - 2);
  memo.set(n, value);
  return value;
}

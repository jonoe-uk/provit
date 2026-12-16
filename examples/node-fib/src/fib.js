// Planted slowdown: naive recursion recomputes the same subproblems exponentially.
export function fib(n) {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

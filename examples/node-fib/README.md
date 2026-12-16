# node-fib

A tiny Node example with a planted slowdown: `fib` recomputes the same subproblems exponentially. Memoising it is the expected fix. It doubles as an end-to-end test for PROVIT.

The benchmark spec is `provit.bench.json`. Run the whole loop from the repository root with `npm run day1`.

# react-list

A searchable contact list with a planted slowdown, used by PROVIT's React benchmarks and tests.

Typing in the filter box re-renders every visible row, and each row does real work (`scoreFor`), although a row's contact never changes. The three specs measure the same scenario three ways:

- `provit.render-count.bench.json`: how many components re-render (an exact count, so any drop counts).
- `provit.render-time.bench.json`: time React spends rendering, from the Profiler.
- `provit.interaction-latency.bench.json`: time from each interaction until the page has settled.

Keep the answer out of this directory: the candidate fixes live in `packages/core/test/fixtures/`, so an agent working here cannot read them.

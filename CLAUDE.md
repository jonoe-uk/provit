# PROVIT

"Prove every change." Finds a slowdown in a React or Node project, gets it fixed on an isolated git branch, and proves the fix with before-and-after measurements. Open source (Apache-2.0), part of the jonoe̸ ecosystem. In prose the name is PROVIT; in code it is `provit`. UK English.

## Commands

```bash
npm install          # workspaces; links packages/*
npm test             # node:test via tsx, all packages
npm run typecheck    # tsc, no emit
npm run day1         # full loop on examples/node-fib in a scratch git repo
```

Never commit or push unless asked.

## Layout

- `packages/core` (`@jonoe/provit-core`): the engine. `bench/` (spec, child-process runner, canonical output digests), `compare/` (median, noise, Mann-Whitney, verdict), `git/` (worktrees, reading files at a ref), `fixer/` (interface only), `report/`. Top level: `baseline.ts`, `measure.ts`, `store.ts`, `env.ts`, `equivalence.ts`.
- `packages/cli` (`@jonoe/provit`) and `packages/mcp` (`@jonoe/provit-mcp`): stubs until Day 2 and Day 3. They stay thin: no measurement logic outside core.
- `examples/`: small apps with planted slowdowns. They double as end-to-end tests.
- `packages/core/test/fixtures/`: candidate fixes used by tests. Keep them out of `examples/` so an agent working on an example cannot read the answer.

## Rules that must not be broken

1. **Benchmark spec comes from main**, via the stored baseline record, never from the fix worktree.
2. **Baselines run in a detached checkout of the base commit**, never in the user's working tree.
3. **Never touch the user's working tree.** Fixes happen in a worktree on a `provit/<name>-<id>` branch. PROVIT's worktrees and records live under the repo's `.git/provit/`.
4. **Improved = at least 5% faster AND more than 2x run-to-run noise, on the median of 10 runs.** Noise is scaled MAD (larger of the two sides). Exact counts: any drop counts. Mann-Whitney p is reported, not a gate.
5. **A faster fix whose outputs differ is not a fix.** `accepted` needs `improved` and `equivalent`.
6. **One run = one fresh Node process**, `NODE_ENV=production`, all `NODE_*` variables stripped, child killed once it replies. A sample includes module import time. Return values AND mutated arguments are digested for the differential check.
7. `measureFix` refuses to compare across a different Node version, platform, arch, hardware or build mode, and refuses any path that is not the root of a PROVIT fix worktree (`.git/provit/worktrees/`), and refuses if the benchmark created or changed files in it.
8. `loadBaseline` re-reads the spec at the base commit, checks its hash, and requires the commit to still be on `baseRef` (never a `provit/*` branch). Samples and digests in the record are trusted as written: records are not tamper-proof against something with write access to `.git`.
9. Run git with `execFile`, never a shell. Ids, commits and paths from callers are validated before use.
10. Known limit: measured code shares a process with the timer. The runner captures the clock and IPC first and checks a nonce, but code patching `JSON` or `Array.prototype` could still fake digests or timing (e.g. via `process._send`). Warm-up cost is not timed. The diff review and the independent verifier cover that.

## Conventions

- TypeScript, ESM, `.js` extensions in relative imports. `runner.mjs` and `canonical.mjs` are plain JS on purpose: the child process starts with bare `node`.
- Tests use `node:test` and run real child processes and real git repos in temp directories. No mocks for git or the runner.
- Every tool response should include the exact command so a person can reproduce it.
- Brand, for docs and UI: Outfit 600 headings, Inter body, JetBrains Mono code; open-source accent orange `#EF9859` as graphics only, never text; no emoji.

## Status

Day 1 of 7 done (Node slice in core). Next: Day 2 CLI plus commit trailers (`Provit-Metric`, `Provit-Result`, `Provit-Equivalent`, `Provit-Report`).

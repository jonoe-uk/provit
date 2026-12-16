# PROVIT

"Prove every change." Finds a slowdown in a React or Node project, gets it fixed on an isolated git branch, and proves the fix with before-and-after measurements. Open source (Apache-2.0), part of the jonoe̸ ecosystem. In prose the name is PROVIT; in code it is `provit`. UK English.

## Commands

```bash
npm install          # workspaces; links packages/*
npm test             # node:test via tsx, all packages
npm run typecheck    # tsc, no emit
npm run day1         # full loop through the core API on examples/node-fib in a scratch git repo
npm run provit -- <command>   # the CLI from source: scan, baseline, worktree, measure, report, check
```

The loop by hand, from a repo that has a `provit.bench.json` committed on `main`:

```bash
npm run provit -- scan --repo <repo>                            # ranked candidates from a CPU profile
npm run provit -- baseline --repo <repo>                        # prints a baseline id
npm run provit -- worktree --repo <repo> --baseline <id>        # isolated branch; make one fix there
npm run provit -- measure --repo <repo> --baseline <id> --worktree <path>
npm run provit -- report --repo <repo> --comparison <id>        # report files + commit with trailers
npm run provit -- check <worktree>/provit-report.json           # CI gate
```

Exit codes: 0 accepted, 1 regressed or outputs differ, 2 error, 3 no clear change.

Never commit or push unless asked.

## Layout

- `packages/core` (`@jonoe/provit-core`): the engine. `bench/` (spec, child-process runner, canonical output digests), `detect/` (scan: CPU-profile ranking), `compare/` (median, noise, Mann-Whitney, verdict), `git/` (worktrees, reading files at a ref), `fixer/` (interface only), `report/` (render, plus `publish.ts`: report files and the trailer commit). Top level: `baseline.ts`, `measure.ts`, `store.ts`, `env.ts`, `equivalence.ts`.
- `packages/cli` (`@jonoe/provit`): `cli.ts` (dispatch, exit codes), `commands.ts` (six commands, `node:util` parseArgs, no dependencies). No `bin` or build until Day 6; run it with `npm run provit`.
- `packages/mcp` (`@jonoe/provit-mcp`): stub until Day 3. CLI and MCP stay thin: no measurement logic outside core.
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

## Roadmap notes

- v0.2: `LlmFixer` with provider adapters, then fast-check property tests per fix.
- v0.2: programmatic tool calling (the model scripts the scan, baseline and measure calls in a sandbox) for the `LlmFixer` and the hosted dashboard, where one session drives many candidates in a row. Not v0.1: keep MCP tool outputs small (summary, verdict, ids) so the plain tool-call path stays cheap.

## Commit trailers

`publishReport` commits the fix and `provit-report.md/json` on the fix branch with `Provit-Metric`, `Provit-Result`, `Provit-Equivalent` and `Provit-Report` trailers, written truthfully (a regressed or non-equivalent fix says so).

- It refuses if the code changed since `measure` (diff fingerprint), or if git-ignored files exist.
- It commits with `--no-verify`, then re-checks what landed (code and trailers) and undoes the commit if a post-commit hook changed either.
- `measure` refuses git-ignored files and any existing `provit-report.*` in the worktree: those files are excluded from the diff, so they must be PROVIT's own. One fix per branch; start a new worktree to measure again.
- `git()` strips `GIT_DIR`, `GIT_INDEX_FILE` and similar, so running from a hook cannot redirect it to the user's repo or index. Diffs use `--no-ext-diff --no-textconv`.
- `provit check` only passes a file that has every field `report` writes and is self-consistent (`accepted` agrees with verdict and equivalence). It checks the file, not git; the trailers on the commit are the cross-check.
- It never pushes and never opens a PR: that comes with the MCP `provit_report` tool, with an explicit opt-in.

CLI: every human output ends with `Ran: <exact command>` (paths made absolute); `report` uses the same exit codes as `measure`.

## Status

Days 1 and 2 of 7 done (Node core, CLI, trailers). Next: Day 3 MCP server, five tools over stdio, tested in Claude Code, Cursor and VS Code. Keep tool outputs small.

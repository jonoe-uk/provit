# PROVIT

"Prove every change." Finds a slowdown in a React or Node project, gets it fixed on an isolated git branch, and proves the fix with before-and-after measurements. Open source (Apache-2.0), part of the jonoe̸ ecosystem. In prose the name is PROVIT; in code it is `provit`. UK English.

## Commands

```bash
npm install          # workspaces; links packages/*
npm test             # node:test via tsx, all packages
npm run typecheck    # tsc, no emit
npm run build        # esbuild: packages/cli/dist/provit.mjs and packages/mcp/dist/provit-mcp.mjs, runner files beside each
npm run day1         # full loop through the core API on examples/node-fib in a scratch git repo
npm run provit -- scan --repo <repo> --spec examples/react-list/provit.render-count.bench.json   # a React spec (one per metric)
npm run provit -- <command>   # the CLI from source: scan, baseline, worktree, measure, report, check
```

The loop by hand, from a repo that has a `provit.bench.json` committed on `main`:

```bash
npm run provit -- scan --repo <repo>                            # ranked candidates from a CPU profile
npm run provit -- baseline --repo <repo>                        # prints a baseline id
npm run provit -- worktree --repo <repo> --baseline <id>        # isolated branch; make one fix there
npm run provit -- measure --repo <repo> --baseline <id> --worktree <path>
npm run provit -- report --repo <repo> --comparison <id>        # report files + commit with trailers
npm run provit -- pr --repo <repo> --comparison <id>            # push the branch, open a PR (needs gh); accepted fixes only
npm run provit -- check <worktree>/provit-report.json           # CI gate; also verifies the report against git
```

Exit codes: 0 accepted, 1 regressed or outputs differ, 2 error, 3 no clear change.

Never commit or push unless asked.

## Layout

- `packages/core` (`@jonoe/provit-core`): the engine. `bench/` (spec, child-process runner, canonical output digests, and `react.ts` + `react-hook.js` + `react-harness.js` for React specs), `metrics.ts` (the metric registry: kind, wording, formatting), `detect/` (scan: CPU-profile ranking), `compare/` (median, noise, Mann-Whitney, verdict), `git/` (worktrees, reading files at a ref), `fixer/` (interface only), `report/` (render, plus `publish.ts`: report files and the trailer commit). Top level: `baseline.ts`, `measure.ts`, `store.ts`, `env.ts`, `equivalence.ts`.
- `packages/cli` (`@jonoe/provit`): `cli.ts` (dispatch, exit codes), `commands.ts` (seven commands, `node:util` parseArgs, no dependencies). `npm run build` bundles it with `bin: provit`; still `private` until the Day 6 publish.
- `packages/mcp` (`@jonoe/provit-mcp`): `server.ts` (`createProvitServer`: five tools, zod inputs), `main.ts` (stdio, `--allow-pr`). CLI and MCP stay thin: no measurement logic outside core, and the summaries both return come from `core/src/summary.ts`.
- `packages/test-react-18`: no code, only React 18 as a dependency for the tests. Never published.
- `scripts/build.mjs`: esbuild bundles. `runner.mjs` and `canonical.mjs` are copied beside each bundle because the runner starts as its own bare `node` process. `react-hook.js` and `react-harness.js` are copied beside it too (they are bundled into the page at run time), and `esbuild` and `playwright-core` stay external, loaded only for a React spec.
- `examples/`: small apps with planted slowdowns (`node-fib`, `react-list`). They double as end-to-end tests. A React example needs `react` and `react-dom`: the tests link the repo's `node_modules` into the scratch repo root (git-excluded).
- `packages/core/test/fixtures/`: candidate fixes used by tests. Keep them out of `examples/` so an agent working on an example cannot read the answer.
- `site/`: the provit.sh landing page, one static `index.html` with self-hosted fonts (`site/fonts/`, OFL). The chart uses real samples from `provit measure` on `react-list`, written into the page. `.github/workflows/site.yml` deploys it to GitHub Pages when it changes on main.

## Rules that must not be broken

1. **Benchmark spec comes from main**, via the stored baseline record, never from the fix worktree.
2. **Baselines run in a detached checkout of the base commit**, never in the user's working tree.
3. **Never touch the user's working tree.** Fixes happen in a worktree on a `provit/<name>-<id>` branch. PROVIT's worktrees and records live under the repo's `.git/provit/`.
4. **Improved = at least 5% faster AND more than 2x run-to-run noise, on the median of 10 runs.** Noise is scaled MAD (larger of the two sides). Exact counts: any drop counts. Mann-Whitney p is reported, not a gate.
5. **A faster fix whose outputs differ is not a fix.** `accepted` needs `improved` and `equivalent`.
6. **One run = one fresh Node process**, `NODE_ENV=production`, all `NODE_*` variables stripped, child killed once it replies. **The parent's clock times it.** There is no IPC channel (a hostile target can write junk to one and crash the parent). The job goes in on stdin; the runner marks its phases and returns its result on one ordered pipe (fd 4), through a `writeSync` captured before the target loads, with a nonce the target is never given. A sample is import time plus the timed pass between the parent's timestamps of those markers. The nonce is not secret from a target that inspects its own heap (e.g. `v8.writeHeapSnapshot`), so the defence is that the honest runner writes every marker exactly once: a second marker or result carrying the nonce fails the run as tampering, and the real `start` marker is written before the target loads, so import time cannot be hidden. Outputs are digested after the timed pass, so they must be plain data: a Proxy, an accessor or an inherited element is refused (it would move work out of the timed window). Each run gets a fresh empty `TMPDIR`. Warm-up is not timed. Return values AND mutated arguments are digested for the differential check.
7. **`measureFix` measures main again, interleaved with the fix** (base, fix, fix, base, ...) in the same session, so drift hits both alike. The stored baseline supplies the spec, environment and expected outputs; main must still match them, and a drift of over 10% in main's median is a warning. **After every run both checkouts are fingerprinted**: the fix's code executes right next to main's checkout (`.git/provit/tmp/`), so a run that edits main or leaves a cache behind is refused at once. A `node_modules` in `.git/provit/{tmp,worktrees}`, `.git/provit` or `.git` is refused too (Node would resolve imports through it). `measureFix` refuses to compare across a different Node version, platform, arch, hardware or build mode, and refuses any path that is not the root of a PROVIT fix worktree (`.git/provit/worktrees/`), and refuses if the benchmark created or changed files in it.
8. `loadBaseline` re-reads the spec at the base commit, checks its hash, and requires the commit to still be on `baseRef` (never a `provit/*` branch). Samples and digests in the record are trusted as written: records are not tamper-proof against something with write access to `.git`.
9. Run git with `execFile`, never a shell. Ids, commits and paths from callers are validated before use.
10. Known limits: measured code shares a process with the runner, so code that patches `JSON` or `Array.prototype` could still fake the output digests (timing is the parent's and a forged marker fails the run, so that part holds). A fix can still write outside the temp dir, the worktree and main's checkout (e.g. `$HOME`) or leave a detached grandchild process; only a real sandbox closes that. The diff review and the independent verifier cover these. Specs are timed whole: keep import time and per-run setup honest, because they count.

## React specs (Day 4)

A spec has `kind: "node"` (the default; old specs have no `kind`) or `kind: "react"`. **One metric per React spec**; a repo carries one spec per metric (`provit.<metric>.bench.json`), so a comparison, report and trailer set is always about one number.

- Metrics: `render-time` (time in React's render phase, from V8's CPU samples, ms), `render-count` (component renders React carried out, from V8's call counts, an exact count: any drop counts, no noise rule), `interaction-latency` (parent-side clock from each interaction until two quiet animation frames, ms, summed; work that starts after two quiet frames is not included). Node specs stay `time-ms`. `metrics.ts` is the one place that knows the kind and the wording; `measure`, the report and the CLI use it, never a literal `ms`.
- A run is a fresh headless Chrome (the installed Google Chrome via `playwright-core`, `channel: 'chrome'`; `PROVIT_BROWSER` points at another executable; **no browser is ever downloaded**), offline, fixed viewport, UTC. The component is bundled by esbuild in memory from the checkout (`react-dom/client` aliased to the profiling build: production mode with the Profiler on) and injected with `addScriptTag`, so nothing is written into the checkout. React and react-dom come from the repo's own `node_modules`.
- **No metric is read from JavaScript in the page**, because the fix runs there and could patch it. `react-instrument.ts` edits React's profiling renderer in memory as it is bundled: an empty marker function is called where React sets `PerformedWork` (V8's precise coverage counts the calls), and the render phase's two functions are renamed with a nonce (V8's CPU profiler reports samples beneath them). React 19's code is readable and matched by function name; React 18's is minified and matched by the code around each place. Both are read over CDP. Every anchor must be found exactly once, so a React version that moves them is an error, never a wrong count. In React 18 `react-dom` itself is a whole renderer, so that import is pointed at the profiling one. Interaction latency needs none of this and leaves React untouched. Exactly one `react-dom` client renderer may be in the bundle, and for render count and render time a fix may not bring in another renderer main does not use (`react-dom/server`, `preact`, ...).
- "Has the page settled" is decided in an isolated world (`SETTLE` in `react.ts`), which shares the DOM but not the page's globals, so a patched `requestAnimationFrame` cannot cut latency short.
- The fake `__REACT_DEVTOOLS_GLOBAL_HOOK__` (`react-hook.js`) walks fibres the way DevTools does, only for the per-component breakdown `scan` ranks. Tests check it agrees with the V8 count, and pin exact numbers (515 before, 171 after the memo fix on `react-list`).
- The bundle is loaded with a script tag on purpose: compiled over CDP, the same code is optimised differently (about 100 ms faster on `react-list`).
- `measure` refuses a React fix that changes how it is bundled (`react-config.ts`): tsconfig/jsconfig files and what they extend, `package.json` fields other than metadata, scripts and dependencies, anything in `node_modules`, and Yarn PnP files.
- Equivalence is the DOM: `#root`'s `innerHTML`, read from outside the page after mount and after each measured interaction, digested in Node. A spec's output count is `1 + interactions`, not `inputs.length` (`outputCount`).
- Warm-up interactions run first and are not measured (the first interaction in a fresh page is cold: about 900 ms against 30 ms). `includeMount` measures the first render instead, and disallows warm-up.
- The browser version is part of the environment and must match between baseline and measure.
- `scan` on a React spec ranks components by own render time (Profiler `selfBaseDuration`) with render counts. The file and line are found by name in the bundled repository files: a heuristic, and library components are left out.
- **Known limits (in addition to rule 10):** a fix can still move work to where its metric does not look (out of rendering into an event handler, or past two quiet frames), or render without React, through a renderer PROVIT does not know, or through one main already uses; the diff review and the verifier cover this. The per-component numbers in `scan` come from the page, but `scan` only runs the base commit. Concurrent updates (`useDeferredValue`, `startTransition`) are not waited for if they take longer than two quiet frames, and React restarts them at varying points, so their render count usually varies and is refused. React 18 or newer. The tests run on the pinned 19.x and on 18.3.1 (`packages/test-react-18`, a private workspace that only installs it); 18.0, 18.1, 18.2, 19.0 and 19.2 were measured by hand, 2026-12-16.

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
- `provit check` passes a file only if it has every field `report` writes, is self-consistent, and agrees with git (`verifyReportInGit`): the file is committed and unmodified, the commit's trailers match it, and the code at HEAD has the diff fingerprint the report recorded. `--file-only` skips the git half. On a machine that has PROVIT measurement records (the one that measured), the committed report must equal what its record renders to, and an `id` naming no record is refused (`--no-record` accepts a report measured elsewhere), so editing the report and amending the commit cannot pass. Without the record (CI) it is a consistency check only: whoever can write a commit can write a matching report, trailers and fingerprint, and `check` says so. In GitHub Actions, check out the PR head, not the merge ref, or the diff includes main's newer commits.
- `report` never pushes and never opens a PR. `provit pr` (and `provit_report` with `open_pr`) pushes and opens a PR using the user's `gh` login, and ties everything that leaves the machine to the stored comparison record, not to files an agent could have edited: the record says accepted; the fix branch is checked out; HEAD's diff equals the record's `diffHash`; the committed report files equal what the record renders to; the commit is pushed by SHA; the PR body is the committed copy written to a fresh temp file (never the working-directory file, which could be a symlink). Push and `gh` have a 120 s timeout and no prompts.

## MCP server

`npx -y @jonoe/provit-mcp [--allow-pr]` (stdio). Tools: `provit_scan`, `provit_baseline`, `provit_worktree`, `provit_measure`, `provit_report`.

- Outputs are small (summary, verdict, ids, never raw samples) and carry the exact CLI command.
- A fix that regressed or whose outputs differ is a normal result (`exit` 1), not a tool error. Bad input, a refused worktree and so on are tool errors.
- `open_pr` on `provit_report` is refused unless the server was started with `--allow-pr` or `PROVIT_ALLOW_PR=1`. The agent cannot flip that through a tool argument, so a single `mcp__provit__*` allow rule does not also approve publishing. The refusal happens before anything is written.
- Long calls: `provit_baseline` and `provit_measure` run 10 to 20 fresh processes. Specs should take well under a second per run, or a client with a short tool timeout will give up first.

CLI: every human output ends with `Ran: <exact command>` (paths made absolute); `report` uses the same exit codes as `measure`.

## Status

Days 1 to 4 of 7 done (Node core, CLI, trailers, MCP server, build, PR opening, git-verified check, interleaved measuring, React specs). The MCP server is tested over real stdio with the official MCP client, not yet by hand in Claude Code, Cursor and VS Code. Next: Day 5, the Claude Code plugin. Day 6: publish (bundle core into both packages, decide on package-lock.json).

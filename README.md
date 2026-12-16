# PROVIT

**Prove every change.** PROVIT finds a performance slowdown in a React or Node project, gets it fixed on an isolated git branch, and proves the fix with before-and-after measurements. Open source, Apache-2.0, from jonoe̸.

Status: pre-release. Days 1 to 4 of the v0.1 build: the Node and React measurement core, the CLI and the MCP server work end to end.

```bash
npm install
npm test
npm run day1   # baseline, worktree, fix, measure, report on examples/node-fib
npm run provit -- help   # the CLI, from source
```

## React

A React spec measures one metric per spec: `render-time`, `render-count` (an exact count of components that re-rendered) or `interaction-latency`. It runs in a fresh headless Chrome, so PROVIT needs Google Chrome installed (set `PROVIT_BROWSER` to use another Chrome or Chromium executable; no browser is downloaded). Your repository needs `react` and `react-dom` 18 or newer installed.

```bash
npm run provit -- scan --repo <repo> --spec examples/react-list/provit.render-count.bench.json
```

`examples/react-list` has a planted slowdown and one spec per metric.

## Use it from an agent (MCP)

```bash
npm run build   # until the Day 6 publish; then: npx -y @jonoe/provit-mcp
```

Claude Code (from the repository you want to speed up):

```bash
claude mcp add provit -- node /path/to/provit/packages/mcp/dist/provit-mcp.mjs
```

Cursor (`.cursor/mcp.json`) and VS Code (`.vscode/mcp.json`) take the same command and args in their own config shape. Add `--allow-pr` only if you want the agent to be able to push a fix branch and open a pull request; without it `provit_report` writes and commits the report and nothing leaves your machine.

See [CLAUDE.md](CLAUDE.md) for the layout and the rules the engine enforces.

# PROVIT

**Prove every change.** PROVIT finds a performance slowdown in a React or Node project, gets it fixed on an isolated git branch, and proves the fix with before-and-after measurements. Open source, Apache-2.0, from jonoe̸.

Status: pre-release. Days 1 and 2 of the v0.1 build: the Node measurement core and the CLI work end to end.

```bash
npm install
npm test
npm run day1   # baseline, worktree, fix, measure, report on examples/node-fib
npm run provit -- help   # the CLI, from source
```

See [CLAUDE.md](CLAUDE.md) for the layout and the rules the engine enforces.

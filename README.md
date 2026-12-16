# PROVIT

**Prove every change.** PROVIT finds a performance slowdown in a React or Node project, gets it fixed on an isolated git branch, and proves the fix with before-and-after measurements. Open source, Apache-2.0, from jonoe̸.

Status: pre-release. Day 1 of the v0.1 build: the Node measurement core works end to end.

```bash
npm install
npm test
npm run day1   # baseline, worktree, fix, measure, report on examples/node-fib
```

See [CLAUDE.md](CLAUDE.md) for the layout and the rules the engine enforces.

import path from 'node:path';

const PATH_FLAGS = ['--repo', '--worktree'];

/** Quotes one argument so the line can be pasted back into a shell. */
export function quoteArg(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * The CLI command equivalent to an operation, for "reproduce" lines. Paths given with --repo and
 * --worktree are made absolute, so the line works from any directory. Used by the CLI for what the
 * user typed and by the MCP server for what an agent asked for.
 */
export function commandLine(name: string, args: string[], cwd = process.cwd()): string {
  const resolved = args.map((arg, i) => {
    const flag = PATH_FLAGS.find((f) => arg.startsWith(`${f}=`));
    if (flag) return `${flag}=${path.resolve(cwd, arg.slice(flag.length + 1))}`;
    return PATH_FLAGS.includes(args[i - 1] ?? '') ? path.resolve(cwd, arg) : arg;
  });
  return ['provit', name, ...resolved].map(quoteArg).join(' ');
}

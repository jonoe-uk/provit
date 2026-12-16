import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { commandLine } from '@jonoe/provit-core';
import { commands, type Command } from './commands.js';

/**
 * Exit codes, so CI can tell the cases apart:
 *   0 accepted (improved, outputs matched)   1 regressed, or outputs differ
 *   2 error or bad usage                     3 no clear change
 */
export const EXIT = { accepted: 0, failed: 1, error: 2, noChange: 3 } as const;

export interface Io {
  out(text: string): void;
  err(text: string): void;
  cwd: string;
}

export class UsageError extends Error {}

export const HELP = `PROVIT: prove every change.

Usage: provit <command> [options]

Commands:
  scan       [--spec <path>] [--base main] [--top 5]   rank slowdown candidates from a CPU profile
  baseline   [--spec <path>] [--base main] [--runs n]  measure the base branch
  worktree   --baseline <id>                           create an isolated branch for the fix
  measure    --baseline <id> --worktree <path>         measure the fix and compare
  report     --comparison <id>                         write the proof report and commit with trailers
  pr         --comparison <id> [--remote origin]       push the branch and open a PR (uses your gh login)
  check      <provit-report.json> [--file-only|--no-record]  exit non-zero unless the report shows an accepted fix;
                                                       checks it against the commit, the code and, where it
                                                       exists, the local measurement record

Every command takes --repo <path> (default: the current directory) and --json.
Exit codes: 0 accepted, 1 regressed or outputs differ, 2 error, 3 no clear change.
`;

export function version(): string {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
}

export { commandLine };

export interface Parsed<T extends ParseArgsOptionsConfig> {
  values: ReturnType<typeof parseArgs<{ options: T; allowPositionals: true }>>['values'];
  positionals: string[];
}

export function parse<T extends ParseArgsOptionsConfig>(args: string[], options: T): Parsed<T> {
  try {
    const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
    return { values, positionals } as Parsed<T>;
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [name, ...args] = argv;
  try {
    if (name === undefined || name === 'help' || name === '--help' || name === '-h') {
      io.out(HELP);
      return name === undefined ? EXIT.error : EXIT.accepted;
    }
    if (name === '--version' || name === '-v') {
      io.out(`${version()}\n`);
      return EXIT.accepted;
    }
    const command: Command | undefined = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (!command) {
      io.err(`provit: unknown command "${name}"\n\n${HELP}`);
      return EXIT.error;
    }
    return await command(args, io, commandLine(name, args, io.cwd));
  } catch (err) {
    io.err(`provit: ${(err as Error).message}\n`);
    if (err instanceof UsageError) io.err(`Run "provit help" for usage.\n`);
    return EXIT.error;
  }
}

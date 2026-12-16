import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createProvitServer } from './server.js';
import pkg from '../package.json' with { type: 'json' };

const HELP = `provit-mcp: the PROVIT MCP server (stdio). Five tools: provit_scan, provit_baseline, provit_worktree, provit_measure, provit_report.

  npx -y @jonoe/provit-mcp [--allow-pr]

--allow-pr    let provit_report push the fix branch and open a pull request (also PROVIT_ALLOW_PR=1).
              Off by default: approving the tools in your agent does not also approve publishing.
`;

const args = process.argv.slice(2);
const unknown = args.filter((a) => !['--allow-pr', '--help', '-h', '--version', '-v'].includes(a));

if (unknown.length > 0) {
  process.stderr.write(`unknown option: ${unknown[0]}\n\n${HELP}`);
  process.exitCode = 2;
} else if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(HELP);
} else if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${pkg.version}\n`);
} else {
  const allowPr = args.includes('--allow-pr') || process.env.PROVIT_ALLOW_PR === '1';
  // stdout belongs to the protocol; anything for a person goes to stderr.
  process.stderr.write(`provit-mcp ${pkg.version} on stdio${allowPr ? ' (pull requests allowed)' : ''}\n`);
  await serveStdio(() => createProvitServer({ version: pkg.version, allowPr }));
}

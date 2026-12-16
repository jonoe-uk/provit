// Bundles the CLI and the MCP server into one file each, with core and its dependencies inside, so
// `npx -y @jonoe/provit-mcp` needs nothing but Node. The benchmark runner is NOT bundled: it is
// started as its own bare `node` process, so runner.mjs and canonical.mjs are copied next to each bundle.
// React specs bundle the user's component at run time, so esbuild (it has a native binary) and
// playwright-core stay external, loaded only when a React spec runs, and the two page-side files
// (react-hook.js, react-harness.js) are copied next to the bundle for that bundling to read.
import { build } from 'esbuild';
import { chmod, copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bench = path.join(root, 'packages/core/src/bench');

const targets = [
  { entry: 'packages/cli/src/main.ts', out: 'packages/cli/dist/provit.mjs' },
  { entry: 'packages/mcp/src/main.ts', out: 'packages/mcp/dist/provit-mcp.mjs' },
];

// Bundled CommonJS dependencies call require(); give them one.
const banner = `#!/usr/bin/env node
import { createRequire as __provitCreateRequire } from 'node:module';
const require = __provitCreateRequire(import.meta.url);`;

for (const { entry, out } of targets) {
  const outfile = path.join(root, out);
  await rm(path.dirname(outfile), { recursive: true, force: true });
  await mkdir(path.dirname(outfile), { recursive: true });
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: { js: banner },
    legalComments: 'none',
    external: ['esbuild', 'playwright-core'],
    logLevel: 'warning',
  });
  await chmod(outfile, 0o755);
  for (const file of ['runner.mjs', 'canonical.mjs', 'react-hook.js', 'react-harness.js']) await copyFile(path.join(bench, file), path.join(path.dirname(outfile), file));
  console.log(`built ${out}`);
}

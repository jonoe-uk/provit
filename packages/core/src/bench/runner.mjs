// One benchmark run, in a fresh child process. No IPC channel: a hostile target can write garbage to
// an IPC fd and crash the parent, and can hook process._send. Instead:
//
//   stdin  parent -> runner   one JSON line { root, spec, nonce }, read with readSync before the target loads
//   fd 4   runner -> parent   lines "<nonce> <phase>" and one "<nonce> result <json>", written with a
//                             writeSync captured before the target loads
//
//   start -> (import the target) -> imported -> (warm-up) -> timed -> (one pass) -> timed-end -> result
//
// The PARENT timestamps each marker when it arrives and computes the sample from its own clock:
// import time (start to imported) plus the timed pass (timed to timed-end). The nonce is consumed from
// stdin before any target code runs, so the target never sees it and cannot forge a marker; junk it
// writes to fd 4 is ignored. Patching process.hrtime, Number, JSON or the process object cannot
// shorten or forge a phase. The child's own timing (childMs) is only reported, never used.
//
// Plain JS on purpose: it has to start under bare `node`, with no loader, so that the code being
// measured is the only thing that differs between the baseline and the fix.
//
// Limit: code that patches globals such as JSON or Array.prototype could still fake the output
// digests. That is what the diff review and the independent verifier are for.

import { readSync, writeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest, preview } from './canonical.mjs';

const hrtime = process.hrtime.bigint;
const MARKER_FD = 4;
// Captured as plain values before the target loads: an ES import binding can be rebound by code that
// patches `fs` and calls module.syncBuiltinESMExports(), a captured constant cannot.
const write = writeSync;
const stringify = JSON.stringify;
const exit = process.exit.bind(process);

async function run({ root, spec }, mark) {
  const file = path.resolve(root, spec.target.module);

  // Import time counts: work moved into module initialisation is still work the process does.
  mark('start');
  const importStart = hrtime();
  const mod = await import(pathToFileURL(file).href);
  const importEnd = hrtime();
  mark('imported');

  const name = spec.target.export;
  let fn = mod[name];
  if (typeof fn !== 'function' && mod.default && typeof mod.default[name] === 'function') {
    fn = mod.default[name];
  }
  if (typeof fn !== 'function') {
    throw new Error(`export "${name}" of ${spec.target.module} is not a function`);
  }

  if (spec.warmup) {
    for (let pass = 0; pass < spec.warmup.passes; pass++) {
      for (const args of spec.warmup.inputs) {
        let r = fn(...args);
        if (r && typeof r.then === 'function') r = await r;
      }
    }
  }

  globalThis.gc?.();

  const results = new Array(spec.inputs.length);
  mark('timed');
  const start = hrtime();
  for (let i = 0; i < spec.inputs.length; i++) {
    let r = fn(...spec.inputs[i]);
    if (r && typeof r.then === 'function') r = await r;
    results[i] = r;
  }
  const end = hrtime();
  mark('timed-end');

  // Digest the return value AND the arguments after the call, so a function that works by mutating
  // its arguments in place cannot be "fixed" by one that does nothing.
  const observed = results.map((result, i) => ({ result, args: spec.inputs[i] }));
  return {
    ok: true,
    childMs: Number(importEnd - importStart + (end - start)) / 1e6,
    digests: observed.map((o) => digest(o)),
    previews: observed.map((o) => preview(o)),
  };
}

/** Reads the job line from stdin synchronously, before any target code can run. */
function readJob() {
  const chunk = Buffer.alloc(65536);
  const parts = [];
  for (;;) {
    let n;
    try {
      n = readSync(0, chunk, 0, chunk.length, null);
    } catch (err) {
      if (err.code === 'EAGAIN') continue;
      if (err.code === 'EOF') break;
      throw err;
    }
    if (n === 0) break;
    parts.push(Buffer.from(chunk.subarray(0, n)));
    if (chunk.subarray(0, n).includes(10)) break;
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

const job = readJob();
const nonce = job.nonce;
// Plain string concatenation and a captured writeSync: nothing the target patches is on this path.
const mark = (phase) => write(MARKER_FD, nonce + ' ' + phase + '\n');

let reply;
try {
  reply = await run(job, mark);
} catch (err) {
  reply = { ok: false, error: String(err?.stack ?? err) };
}
delete reply.phase;
write(MARKER_FD, nonce + ' result ' + stringify(reply) + '\n');
exit(0);

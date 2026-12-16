// One benchmark run, in a fresh child process. The parent sends { root, spec, nonce } over IPC and
// gets back { nonce, ok, ms, digests, previews } or { nonce, ok: false, error }.
//
// Plain JS on purpose: it has to start under bare `node`, with no loader, so that the code being
// measured is the only thing that differs between the baseline and the fix.
//
// Hardening, within the limits of one realm: the clock and the IPC channel are captured before the
// target is imported, so a module that overwrites `process.hrtime` or `process.send` cannot zero
// the timer or answer for us, and the parent only accepts a reply carrying the nonce, which the
// target never sees. Code that patches globals such as JSON or Array.prototype can still lie to
// the digester; that is what the diff review (and the independent verifier) is for.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest, preview } from './canonical.mjs';

const hrtime = process.hrtime.bigint;
const send = process.send.bind(process);

async function run({ root, spec }) {
  const file = path.resolve(root, spec.target.module);

  // Import time counts: work moved into module initialisation is still work the process does.
  const importStart = hrtime();
  const mod = await import(pathToFileURL(file).href);
  const importEnd = hrtime();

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
  const start = hrtime();
  for (let i = 0; i < spec.inputs.length; i++) {
    let r = fn(...spec.inputs[i]);
    if (r && typeof r.then === 'function') r = await r;
    results[i] = r;
  }
  const end = hrtime();

  // Digest the return value AND the arguments after the call, so a function that works by mutating
  // its arguments in place cannot be "fixed" by one that does nothing.
  const observed = results.map((result, i) => ({ result, args: spec.inputs[i] }));
  return {
    ok: true,
    ms: Number(importEnd - importStart + (end - start)) / 1e6,
    digests: observed.map((o) => digest(o)),
    previews: observed.map((o) => preview(o)),
  };
}

process.once('message', async (job) => {
  let reply;
  try {
    reply = await run(job);
  } catch (err) {
    reply = { ok: false, error: String(err?.stack ?? err) };
  }
  send({ ...reply, nonce: job.nonce }, () => process.exit(0));
});

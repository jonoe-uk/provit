// Canonical serialisation of benchmark outputs, for the differential check.
// Plain JS because the benchmark runner (a child process) imports it with bare `node`.
//
// Strict on purpose: 1 and '1' differ, -0 and 0 differ, key order does not matter, Map and Set
// order does not matter. A fix whose output differs in any of those ways is reported, not waved through.

import { createHash } from 'node:crypto';
import { types } from 'node:util';

/**
 * Outputs are digested after the timed pass, so lazy values (a Proxy, a getter) would move their work
 * out of the timed window. Outputs must therefore be plain data: no Proxies, no accessors.
 */
function plain(value, key) {
  const d = Object.getOwnPropertyDescriptor(value, key);
  if (d && (d.get || d.set)) {
    throw new Error(`output has an accessor property "${String(key)}"; outputs must be plain data, because lazy values would move work out of the timed pass`);
  }
  return d;
}

export function canonicalise(value, path = new Set()) {
  switch (typeof value) {
    case 'undefined':
      return 'undefined';
    case 'number':
      return Object.is(value, -0) ? '-0' : String(value);
    case 'bigint':
      return `${value}n`;
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return String(value);
    case 'symbol':
      return `symbol(${String(value.description)})`;
    case 'function':
      return `function(${value.name})`;
  }
  if (value === null) return 'null';
  if (types.isProxy(value)) {
    throw new Error('output is a Proxy; outputs must be plain data, because lazy values would move work out of the timed pass');
  }
  if (path.has(value)) return '[circular]';
  path.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let i = 0; i < value.length; i++) {
        const d = plain(value, i);
        if (d) items.push(canonicalise(value[i], path));
        else if (i in value) throw new Error('output array inherits an element from its prototype; outputs must be plain data');
        else items.push('<hole>');
      }
      return `[${items.join(',')}]`;
    }
    if (value instanceof Date) return `date(${value.getTime()})`;
    if (value instanceof RegExp) return `regexp(${value})`;
    if (value instanceof Error) {
      const extra = Object.keys(value).sort().map((k) => (plain(value, k), `${JSON.stringify(k)}:${canonicalise(value[k], path)}`));
      const cause = value.cause === undefined ? '' : `,cause:${canonicalise(value.cause, path)}`;
      return `error(${value.constructor?.name}:${value.name}:${value.message}{${extra.join(',')}}${cause})`;
    }
    if (Object.hasOwn(value, Symbol.iterator)) throw new Error('output overrides its own iterator; outputs must be plain data');
    if (value instanceof Map) {
      const entries = [...value].map(([k, v]) => `${canonicalise(k, path)}=>${canonicalise(v, path)}`);
      return `map{${entries.sort().join(',')}}`;
    }
    if (value instanceof Set) {
      return `set{${[...value].map((v) => canonicalise(v, path)).sort().join(',')}}`;
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return `${value.constructor.name}[${bytes.join(',')}]`;
    }
    if (value instanceof ArrayBuffer) return `ArrayBuffer[${new Uint8Array(value).join(',')}]`;
    // Class instances differ from plain objects with the same fields; boxed primitives carry their value.
    const proto = Object.getPrototypeOf(value);
    const tag = proto === Object.prototype || proto === null ? '' : `${value.constructor?.name ?? 'anonymous'}`;
    const kind = Object.prototype.toString.call(value);
    const boxed = ['[object Number]', '[object String]', '[object Boolean]', '[object BigInt]', '[object Symbol]'].includes(kind)
      ? `<${canonicalise(value.valueOf(), path)}>`
      : '';
    const keys = Object.keys(value).sort();
    return `${tag}${boxed}{${keys.map((k) => (plain(value, k), `${JSON.stringify(k)}:${canonicalise(value[k], path)}`)).join(',')}}`;
  } finally {
    path.delete(value);
  }
}

export function digest(value) {
  return createHash('sha256').update(canonicalise(value)).digest('hex').slice(0, 16);
}

/** Short, human-readable form of an output, for mismatch messages. */
export function preview(value, max = 120) {
  const text = canonicalise(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

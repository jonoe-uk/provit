import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gitCommonDir } from './git/index.js';

export type RecordKind = 'baseline' | 'comparison';

const PREFIX: Record<RecordKind, string> = { baseline: 'base', comparison: 'cmp' };
const ID_PATTERN = /^(base|cmp)-\d{14}-[0-9a-f]{4}$/;

export function newId(kind: RecordKind, now = new Date()): string {
  const stamp = now.toISOString().replace(/\D/g, '').slice(0, 14);
  return `${PREFIX[kind]}-${stamp}-${randomBytes(2).toString('hex')}`;
}

async function fileFor(repo: string, kind: RecordKind, id: string): Promise<string> {
  // Ids arrive from tool callers, so refuse anything that could climb out of the records folder.
  if (!ID_PATTERN.test(id) || !id.startsWith(PREFIX[kind])) throw new Error(`invalid ${kind} id: ${id}`);
  return path.join(await gitCommonDir(repo), 'provit', `${kind}s`, `${id}.json`);
}

export async function saveRecord(repo: string, kind: RecordKind, record: { id: string }): Promise<void> {
  const file = await fileFor(repo, kind, record.id);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
}

export async function loadRecord<T>(repo: string, kind: RecordKind, id: string): Promise<T> {
  const file = await fileFor(repo, kind, id);
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`no ${kind} with id ${id}`);
    throw err;
  }
}

/** True if this repository has stored any records of the kind: it is a machine that did measuring. */
export async function hasRecords(repo: string, kind: RecordKind): Promise<boolean> {
  const dir = path.join(await gitCommonDir(repo), 'provit', `${kind}s`);
  return (await readdir(dir).catch(() => [] as string[])).some((f) => f.endsWith('.json'));
}

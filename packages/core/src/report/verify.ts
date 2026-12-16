import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { diffFingerprint, git, isCommitSha } from '../git/index.js';
import { hasRecords, loadRecord } from '../store.js';
import type { ComparisonRecord } from '../types.js';
import { renderReportJson } from './index.js';
import { readTrailers } from './publish.js';

export interface GitVerification {
  ok: boolean;
  problems: string[];
  /** The commit that holds the report. */
  commit?: string;
  /**
   * True if the report was also matched against the measurement record PROVIT stored when it measured
   * (on the machine that measured). False (no record here, e.g. in CI): the git checks are a
   * consistency check only. Whoever can write a commit can write a matching report, trailers and
   * fingerprint, so without the record this does not show the numbers were measured.
   */
  crossChecked: boolean;
}

/**
 * Checks a provit-report.json against git, not just against itself: the file is committed and
 * unmodified, the commit's trailers agree with it, and the code at HEAD is exactly the code the
 * report says was measured. A hand-made file can have every field and still fail here.
 *
 * It cannot prove the measurements were honest (that needs the measuring machine's records);
 * it proves the report, the commit and the code belong together.
 */
export interface VerifyOptions {
  /**
   * On a machine that has PROVIT measurement records (the one that measured), the report must match one
   * of them: an `id` naming no record is a forgery, not a CI checkout. Default true. Pass false for a
   * report measured elsewhere (e.g. a PR branch fetched onto a machine that has its own records).
   */
  requireRecord?: boolean;
}

export async function verifyReportInGit(file: string, opts: VerifyOptions = {}): Promise<GitVerification> {
  const problems: string[] = [];
  const abs = path.resolve(file);

  let top: string;
  try {
    top = await realpath((await git(path.dirname(abs), ['rev-parse', '--show-toplevel'])).trim());
  } catch {
    return { ok: false, crossChecked: false, problems: ['the report is not inside a git repository, so it cannot be checked against a commit'] };
  }
  let real: string;
  try {
    real = await realpath(abs);
  } catch {
    return { ok: false, crossChecked: false, problems: [`${abs} does not exist; run report first`] };
  }
  const rel = path.relative(top, real).split(path.sep).join('/');
  if (rel !== 'provit-report.json') {
    return { ok: false, crossChecked: false, problems: [`the report must be provit-report.json at the repository root, found ${rel}`] };
  }

  const commit = (await git(top, ['log', '-1', '--format=%H', '--', rel])).trim();
  if (!commit) return { ok: false, crossChecked: false, problems: ['provit-report.json is not committed'] };

  const committedText = await git(top, ['show', `${commit}:${rel}`]);
  if (committedText !== (await readFile(abs, 'utf8'))) {
    problems.push('provit-report.json differs from the committed copy');
  }

  let report: Record<string, any>;
  try {
    report = JSON.parse(committedText);
  } catch {
    return { ok: false, commit, crossChecked: false, problems: [...problems, 'the committed provit-report.json is not valid JSON'] };
  }

  const trailers = await readTrailers(top, commit);
  const expected: Record<string, string> = {
    'Provit-Metric': String(report.metric),
    'Provit-Result': String(report.verdict),
    'Provit-Equivalent': report.equivalence?.equivalent ? 'yes' : 'no',
    'Provit-Report': rel,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (trailers[key as keyof typeof trailers] !== value) {
      problems.push(`commit ${commit.slice(0, 7)} says ${key}: ${trailers[key as keyof typeof trailers] ?? '(missing)'}, the report says ${value}`);
    }
  }

  const base = String(report.baseCommit);
  if (!isCommitSha(base)) {
    problems.push('the report has no valid base commit');
  } else {
    const haveBase = await git(top, ['cat-file', '-e', `${base}^{commit}`]).then(() => true, () => false);
    if (!haveBase) {
      problems.push(`base commit ${base.slice(0, 7)} is not in this checkout (a shallow clone? fetch the full history)`);
    } else {
      const now = await diffFingerprint(top, base, { committed: true });
      if (now !== report.diffHash) {
        problems.push('the code in HEAD is not the code the report measured (it changed after measuring, or the report is for other code)');
      }
    }
  }

  // The stronger check, when this machine has the measurement record: the report must be exactly what
  // the record renders to. Editing the report and amending the commit message cannot get past this.
  let crossChecked = false;
  const record = /^cmp-\d{14}-[0-9a-f]{4}$/.test(String(report.id))
    ? await loadRecord<ComparisonRecord>(top, 'comparison', String(report.id)).catch(() => undefined)
    : undefined;
  if (record) {
    crossChecked = true;
    if (renderReportJson(record) !== committedText) {
      problems.push(`the report differs from the measurement record ${report.id} that PROVIT stored when it measured`);
    }
  } else if ((opts.requireRecord ?? true) && (await hasRecords(top, 'comparison'))) {
    problems.push(
      `this machine has PROVIT measurement records but none is ${String(report.id)}, so the report was not measured here ` +
        '(pass --no-record if it was measured elsewhere and you accept a consistency check only)',
    );
  }

  return { ok: problems.length === 0, problems, commit, crossChecked };
}

import { createHash } from 'node:crypto';
import os from 'node:os';

export interface Environment {
  node: string;
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCount: number;
  /** Short hash of CPU model, core count and memory. No hostname, so reports are safe to publish. */
  hardware: string;
  buildMode: string;
  /** One-minute load average when captured. */
  load1: number;
  /** React specs only: the browser version that measured. Results from different browsers are not comparable. */
  browser?: string;
}

/** Benchmarks always run with NODE_ENV=production: dev builds are not production builds. */
export const BUILD_MODE = 'production';

export function captureEnvironment(extra: { browser?: string } = {}): Environment {
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model ?? 'unknown';
  const memGb = Math.round(os.totalmem() / 2 ** 30);
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuModel,
    cpuCount: cpus.length,
    hardware: createHash('sha256').update(`${cpuModel}|${cpus.length}|${memGb}`).digest('hex').slice(0, 8),
    buildMode: BUILD_MODE,
    load1: os.loadavg()[0] ?? 0,
    ...(extra.browser ? { browser: extra.browser } : {}),
  };
}

const MUST_MATCH = ['node', 'platform', 'arch', 'hardware', 'buildMode'] as const;

/** Differences that make two runs incomparable. Empty means they can be compared. */
export function environmentMismatches(baseline: Environment, now: Environment): string[] {
  const keys = [...MUST_MATCH, ...(baseline.browser || now.browser ? (['browser'] as const) : [])];
  return keys.filter((k) => baseline[k] !== now[k]).map((k) => `${k}: baseline ${baseline[k] ?? 'none'}, now ${now[k] ?? 'none'}`);
}

/** Background load skews results, so say so rather than hide it. */
export function loadWarning(env: Environment): string | undefined {
  const perCore = env.load1 / Math.max(1, env.cpuCount);
  return perCore > 0.5
    ? `machine was busy (load ${env.load1.toFixed(1)} on ${env.cpuCount} cores); results may be noisy`
    : undefined;
}

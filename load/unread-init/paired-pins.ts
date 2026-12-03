import { arch, cpus, hostname, platform, release, totalmem } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import type { Arm, resolveArm } from './paired-arms.ts';

export const pairedArmCommits = {
  eager: '7631a6eb8ee5ee8f12271a067f447af57da04ee9',
  d: 'c9b9296c9b1fc71d8f7f460e3fb82b02415fd773',
} as const;

export function hostFingerprint() {
  const processors = cpus();
  return { hostname: hostname(), platform: platform(), release: release(), arch: arch(), cpu: processors[0]?.model ?? null,
    cpus: processors.length, memory: totalmem() };
}

export interface LocalPins {
  harnessCommit: string;
  armPins: Record<Arm, ReturnType<typeof resolveArm>>;
  sourceHashes: Record<string, string>;
  senderBaselineMethod: string;
  node: string;
  pinnedNode: string;
  sqlx: string;
  readSqlHash: string;
  readRepetitions: number;
  hostFingerprint: ReturnType<typeof hostFingerprint>;
  image: string | undefined;
}

export interface DatabasePins {
  imageID: string;
  docker: { version: string; cpus: number; memory: number };
  postgres: string;
  settings: Record<string, string>;
  sqlxMigrations: Record<string, unknown>;
}

export type RunPins = LocalPins & DatabasePins;

export function verifyRunPins(original: RunPins, current: LocalPins | DatabasePins) {
  const recorded: Record<string, unknown> = { ...original };
  for (const [key, value] of Object.entries(current)) {
    if (key === 'armPins' && 'armPins' in current) {
      for (const arm of ['eager', 'd'] as const) {
        const before = original.armPins?.[arm];
        const now = current.armPins[arm];
        if (before?.commit !== now.commit || !isDeepStrictEqual(before.files, now.files)) {
          throw new Error(`extension pin mismatch: ${arm} revision or files`);
        }
      }
    } else if (!Object.hasOwn(recorded, key) || !isDeepStrictEqual(recorded[key], value)) {
      throw new Error(`extension pin mismatch: ${key}`);
    }
  }
}

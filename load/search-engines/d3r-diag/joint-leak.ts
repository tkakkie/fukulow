import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { candidates, hasAbsence, type Arm, type Candidate } from './joint-pages.ts';
import { hash } from './joint-plan.ts';
import type { Gate } from './joint-verdict.ts';

type Pointer = {sqlHash: string; report: string};
type Mode = 'short' | 'long';

// The product PR owns #689. The reviewed mapping binds each external formal verdict to its measured arm.
export function jointLeak(file: string | undefined, sqlHashes: Record<Arm, string>) {
  const gates: Record<Mode, Partial<Record<Candidate, Gate>>> = {short: {}, long: {}};
  const reports = [];
  if (file) {
    const input = JSON.parse(readFileSync(file, 'utf8')) as Partial<Record<Mode, Partial<Record<Candidate, Pointer>>>>;
    for (const mode of ['short', 'long'] as const) {
      for (const arm of candidates) {
        const pointer = input[mode]?.[arm];
        if (!pointer) continue;
        assert.ok(mode === 'short' || hasAbsence(arm), 'Unexpected long #689 evidence for V2');
        assert.equal(pointer.sqlHash, sqlHashes[arm], `#689 arm SQL hash differs: ${arm}/${mode}`);
        const path = resolve(dirname(file), pointer.report);
        const raw = readFileSync(path);
        const {validity, verdict} = JSON.parse(raw.toString()) as {validity: string; verdict: string};
        gates[mode][arm] = validity === 'VALID' && (verdict === 'PASS' || verdict === 'FAIL') ? verdict : 'NOT DECIDABLE';
        reports.push({arm, mode, path, sha256: hash(raw), validity, verdict});
      }
    }
  }
  return {gates, reports};
}

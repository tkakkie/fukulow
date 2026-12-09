import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { candidates, hasAbsence, type Arm, type Candidate } from './joint-pages.ts';
import { hash } from './joint-plan.ts';
import type { Gate } from './joint-verdict.ts';

type Pointer = {sqlHash: string; report: string};
const modes = ['short', 'long'] as const;
type Mode = typeof modes[number];

function readIfPresent(path: string): Buffer | undefined {
  try { return readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// The product PR owns #689. The reviewed mapping binds each external formal verdict to its measured arm.
export function jointLeak(file: string | undefined, sqlHashes: Record<Arm, string>) {
  const gates: Record<Mode, Partial<Record<Candidate, Gate>>> = {short: {}, long: {}};
  const reports = [];
  const mapping = file && readIfPresent(file);
  if (file && mapping) {
    const input = JSON.parse(mapping.toString()) as Partial<Record<Mode, Partial<Record<Candidate, Pointer>>>>;
    for (const [mode, pointers] of Object.entries(input)) {
      assert.ok(modes.some(allowed => allowed === mode), `Unknown #689 mode: ${mode}`);
      for (const arm of Object.keys(pointers ?? {})) {
        assert.ok(candidates.some(candidate => candidate === arm), `Unknown #689 candidate: ${arm}`);
      }
    }
    for (const mode of modes) {
      for (const arm of candidates) {
        const pointer = input[mode]?.[arm];
        if (!pointer) continue;
        assert.ok(mode === 'short' || hasAbsence(arm), 'Unexpected long #689 evidence for V2');
        assert.equal(pointer.sqlHash, sqlHashes[arm], `#689 arm SQL hash differs: ${arm}/${mode}`);
        const path = resolve(dirname(file), pointer.report);
        const raw = readIfPresent(path);
        if (!raw) {
          gates[mode][arm] = 'NOT DECIDABLE';
          reports.push({arm, mode, path, missing: true});
          continue;
        }
        const {validity, verdict} = JSON.parse(raw.toString()) as {validity: string; verdict: string};
        gates[mode][arm] = validity === 'VALID' && (verdict === 'PASS' || verdict === 'FAIL') ? verdict : 'NOT DECIDABLE';
        reports.push({arm, mode, path, sha256: hash(raw), validity, verdict});
      }
    }
  }
  return {gates, reports};
}

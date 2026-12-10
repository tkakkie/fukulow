import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import { hostRecord, linuxViolations } from '../harness-core/host-record.ts';
import { defaultPool, s6, type Mode } from './plan.ts';
import { checkInterruptedProject } from './interruption.ts';
import { waitEdgesMs } from './decisions.ts';
import { populate } from './fixture.ts';
import { runRounds } from './rounds.ts';
import { stackLimits, withStack } from './stack.ts';
import { scale } from './workload.ts';
import { rehearsalLabel } from './gate.ts';
import type { Pins } from './pins.ts';
import { openSwapLog } from './swap-series.ts';

export const smokeLabel = 'MAC FUNCTIONAL SMOKE / NOT EVIDENCE';

export async function runSession(options: {out: string; scratch: string; signal: AbortSignal; mode: Mode;
  pins: Pins & {db?: string}; owner?: string; guard: () => Promise<void>;
  verifyEnd: () => void; extra?: object; daemonCpuCount?: number}) {
  const {out, scratch, signal, mode, pins, guard} = options;
  const owner = options.owner ?? randomUUID();
  const label = pins.smoke ? smokeLabel : mode === 'formal' ? 'FORMAL' : rehearsalLabel;
  const profile = scale(pins.smoke);
  mkdirSync(out, {mode: 0o700});
  const raw = join(out, 'raw.jsonl'), provenance = join(out, 'provenance.jsonl');
  writeFileSync(raw, '', {flag: 'wx'});
  writeFileSync(provenance, '', {flag: 'wx'});
  const swap = await openSwapLog(out);
  const record = (row: object) => appendFileSync(provenance, JSON.stringify(row) + '\n');
  const host = (phase: 'before' | 'after') => {
    const reading = hostRecord(out);
    record({phase, host: reading});
    if (!pins.smoke) {
      const problems = linuxViolations(reading);
      if (problems.length) throw new Error(problems.join(', '));
    }
  };
  let complete = false;
  try {
    record({mode: pins.smoke ? 'smoke' : mode, label, pins, pool: defaultPool, waitEdgesMs, s6,
      resources: stackLimits(!pins.smoke), owner, ...options.extra});
    host('before');
    await guard();
    if (mode === 'rehearsal') record({interruption: await checkInterruptedProject(owner, pins.app, scratch, !pins.smoke, signal)});
    await withStack({scratch, app: pins.app, db: pins.db, signal, record, owner, daemonCpuCount: options.daemonCpuCount}, async (stack, snapshot, restore) => {
      const started = performance.now();
      const fixture = await populate(stack, profile, signal);
      record({fixtureMessages: profile.messages, channels: fixture.channels.length, members: fixture.members.length,
        seedMs: performance.now() - started,
        databaseSettings: JSON.parse(stack.sql(`SELECT json_object_agg(name,setting) FROM pg_settings
          WHERE name IN ('autovacuum','full_page_writes','max_connections','checkpoint_timeout','max_wal_size','synchronous_commit')`))});
      await snapshot();
      await runRounds({mode, smoke: pins.smoke, profile, stack, fixture, restore, signal, record,
        guard: async () => guard(), save: row => appendFileSync(raw, JSON.stringify(row) + '\n'), saveSwap: swap.save});
    });
    signal.throwIfAborted();
    await guard();
    options.verifyEnd();
    host('after');
    complete = true;
  } finally {
    writeFileSync(join(out, 'seal.json'), JSON.stringify({mode: pins.smoke ? 'smoke' : mode, label, complete,
      pins: {harness: pins.harness, app: pins.app, db: pins.db}, rawSha256: sha256(readFileSync(raw)),
      provenanceSha256: sha256(readFileSync(provenance)), ...await swap.seal()}, null, 2) + '\n', {flag: 'wx'});
  }
}

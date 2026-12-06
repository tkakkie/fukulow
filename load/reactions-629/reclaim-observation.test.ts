import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { reclaimOrganizations } from './reclaim-fixture.ts';
import { observeReclaim } from './reclaim-observation.ts';
import { judgeReclaim } from './reclaim.ts';

test('a premature purge log exit invalidates formal evidence even after three complete sweeps', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'reclaim-observation-'));
  const path = process.env.PATH;
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    rmSync(directory, { recursive: true, force: true });
  });
  writeFileSync(join(directory, 'docker'), '#!/bin/sh\nexec /bin/cat "${0%/*}/visits"\n', { mode: 0o700 });
  const visits = [];
  for (let sweep = 1; sweep <= 4; sweep++) {
    for (const organization of Object.values(reclaimOrganizations)) {
      visits.push(JSON.stringify({
        timestamp: '2026-12-06T00:00:00.000000Z', level: 'TRACE', target: 'fukulow_receipt_purge_measurement',
        fields: { event: 'receipt_purge_visit', sweep, sequence: visits.length + 1, organization,
          phase: 'discovery', outcome: 'success' },
      }));
    }
  }
  writeFileSync(join(directory, 'visits'), visits.join('\n') + '\n');
  process.env.PATH = [directory, path].join(delimiter);
  const sample = JSON.stringify(Object.fromEntries(Object.keys(reclaimOrganizations)
    .map(label => [label, { rows: 0, oldestExpiredAgeMs: 0 }])));
  const stack = { app: 'unused', sql: () => sample };
  const signal = new AbortController().signal;
  const formal = await observeReclaim(stack, signal, false);
  assert.equal(judgeReclaim(formal.sweeps).status, 'PASS');
  assert.equal(formal.verdict?.status, 'INVALID');
  assert.deepEqual(formal.faults, ['Purge log ended before the observation window closed']);

  const calibration = await observeReclaim(stack, signal, true);
  assert.equal(calibration.sampleTimes.length, 1);
  assert.deepEqual(calibration.faults, []);
});

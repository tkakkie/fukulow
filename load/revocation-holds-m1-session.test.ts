import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdsFixture } from './revocation-holds-fixture.ts';
import { measuredM1 } from './revocation-holds-m1-fixture.ts';
import { m1Id, m1Plan } from './revocation-holds-m1-plan.ts';
import { runM1Session } from './revocation-holds-m1-session.ts';
import { M1PoolStopped, sendAdmission } from './revocation-holds-m1-stop.ts';
import { SetupAbort } from './revocation-holds-setup.ts';

const runner = { requireClaim() {}, progress() {}, interrupted: () => false };

test('a stopped cell skips its remaining slots at both steps while the other cell runs', async () => {
  const attempted: string[] = [];
  const report = await runM1Session(false, {
    ...runner, async measure(slot, id) {
      attempted.push(id);
      if (slot.cell === 'H2048') throw new M1PoolStopped({ rule: 'S1', samples: [] });
      return holdsFixture();
    },
  });
  assert.deepEqual(attempted, [m1Id(m1Plan(false)[0]), ...m1Plan(false).filter(slot => slot.cell === 'Hcap').map(m1Id)]);
  assert.equal(report.runs[0].status, 'STOPPED');
  assert.equal(report.runs[0].baselineContradiction, true);
});

test('S2 records STOPPED on a completed run and skips later slots', async () => {
  const report = await runM1Session(true, {
    ...runner, async measure(slot) {
      if (slot.cell === 'H2048' && slot.arm === 9) {
        const run = measuredM1(slot);
        run.m1Admission = sendAdmission(slot.cell, { metrics: [], admissionRejected: new Map() }, [{
          sender: 'sender', clientMessageId: 'id', status: 503, error: 'send admission unavailable', startedAt: 1, endedAt: 2,
        }]);
        return run;
      }
      return holdsFixture();
    },
  });
  assert.equal(report.runs.length, 3);
  assert.equal(report.runs[0].status, 'STOPPED');
  assert.equal(report.runs[0].stop.rule, 'S2');
  assert.equal(report.runs[0].baselineContradiction, true);
  assert.equal(report.cells[0].reason, 'STOPPED');
});

test('sampled INVALID runs and incomplete attempts are never replaced or rerun', async () => {
  const attempted: string[] = [];
  const report = await runM1Session(false, {
    ...runner, async measure(_slot, id, markSampled) {
      attempted.push(id);
      markSampled();
      if (attempted.length % 2) throw new SetupAbort('failure after sampling began');
      return holdsFixture();
    },
  });
  assert.deepEqual(attempted, m1Plan(false).map(m1Id));
  assert.equal(report.runs.length, 24);
  assert.ok(report.runs.every(run => run.status === 'INVALID'));
});

test('only a SetupAbort retries in place and a second setup abort ends the session', async () => {
  const attempted: string[] = [];
  const report = await runM1Session(true, {
    ...runner, async measure(_slot, id) {
      attempted.push(id);
      throw new SetupAbort('SA2');
    },
  });
  const first = m1Id(m1Plan(true)[0]);
  assert.deepEqual(attempted, [first, `${first}-setup-retry`]);
  assert.equal(report.runs.length, 0);
  assert.equal(report.setupAborts.length, 2);
  assert.match(report.stopped!, /two consecutive setup aborts/);
});

test('an invalid host claim invalidates retained results and prevents subsequent starts', async () => {
  let started = 0;
  const report = await runM1Session(true, {
    ...runner,
    requireClaim() { if (started) throw new Error('host claim replaced'); },
    async measure() { started++; return holdsFixture(); },
  });
  assert.equal(started, 1);
  assert.equal(report.runs[0].status, 'INVALID');
  assert.deepEqual(report.runs[0].invalidReasons, ['host claim replaced']);
});

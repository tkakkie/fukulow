import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatHostBusy } from './launcher/host-busy.ts';
import { requireM1Host } from './revocation-holds-m1-host.ts';

const launch = { session: 'go-session', ledger: '/fixed', hostLedger: '/fixed' };
const marker = formatHostBusy('queue', ['m1'], new Date(0), launch.session);
const host = {
  platform: 'linux', user: 'tomoya', job: 'm1', launchSession: launch.session, busyPath: '/HOST-BUSY',
  read: () => marker, processes: () => '42 node load/revocation-holds.ts', containers: () => '', pid: 42,
};

test('M1 rejects a wrong user, ledger, worker, container or foreign HOST-BUSY before sampling', () => {
  assert.throws(() => requireM1Host(launch, { ...host, user: 'other' }), /measurement user/);
  assert.throws(() => requireM1Host({ ...launch, ledger: '/other' }, host), /fixed host preflight ledger/);
  assert.throws(() => requireM1Host(launch, { ...host, processes: () => '88 cargo test' }), /workers running/);
  assert.throws(() => requireM1Host(launch, { ...host, containers: () => 'running' }), /idle Docker/);
  assert.throws(() => requireM1Host(launch, { ...host, read: () => marker.replace('go-session', 'other') }), /HOST-BUSY/);
});

test('M1 detects loss of its validated host claim', () => {
  let contents = marker;
  const requireClaim = requireM1Host(launch, { ...host, read: () => contents });
  requireClaim();
  contents = marker.replace('go-session', 'other');
  assert.throws(requireClaim, /HOST-BUSY claim changed/);
});

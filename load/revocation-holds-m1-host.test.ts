import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatHostBusy } from './launcher/host-busy.ts';
import { requireM1Host } from './revocation-holds-m1-host.ts';

const launch = { ledger: '/fixed', hostLedger: '/fixed' };
const marker = formatHostBusy('queue', ['m1'], new Date(0), 'queue-session');
const host = {
  platform: 'linux', user: 'tomoya', job: 'm1', launchSession: 'queue-session', busyPath: '/HOST-BUSY',
  read: () => marker, processes: () => '42 1 node load/revocation-holds.ts', containers: () => '', pid: 42,
};

test('M1 rejects a wrong user, ledger, worker, container or foreign HOST-BUSY before sampling', () => {
  assert.throws(() => requireM1Host(launch, { ...host, user: 'other' }), /measurement user/);
  assert.throws(() => requireM1Host({ ...launch, ledger: '/other' }, host), /fixed host preflight ledger/);
  assert.throws(() => requireM1Host(launch, { ...host, processes: () => '88 1 cargo test' }), /workers running/);
  assert.throws(() => requireM1Host(launch, { ...host, containers: () => 'running' }), /idle Docker/);
  assert.throws(() => requireM1Host(launch, { ...host, read: () => marker.replace('queue-session', 'other') }), /HOST-BUSY/);
});

test('M1 requires Linux even for the approved measurement user', () => {
  assert.throws(() => requireM1Host(launch, { ...host, platform: 'darwin' }), /approved Linux measurement user/);
});

test('M1 ignores its ancestor wrappers and rejects an unrelated matching worker', () => {
  const ancestors = [
    ' 40 39 bash -ic "node load/revocation-holds.ts"',
    ' 42 41 node load/revocation-holds.ts',
    ' 39  1 node load/launch.ts',
    ' 41 40 mise exec -- node load/revocation-holds.ts',
  ].join('\n');
  assert.doesNotThrow(() => requireM1Host(launch, { ...host, processes: () => ancestors }));
  const unrelated = '80 39 timeout 5m node load/revocation-holds.ts';
  assert.throws(() => requireM1Host(launch, { ...host, processes: () => `${ancestors}\n${unrelated}` }),
    { message: `M1 workers running: 80 timeout 5m node load/revocation-holds.ts` });
});

test('M1 detects loss of its validated host claim', () => {
  let contents = marker;
  const requireClaim = requireM1Host(launch, { ...host, read: () => contents });
  requireClaim();
  contents = marker.replace('queue-session', 'other');
  assert.throws(requireClaim, /HOST-BUSY claim changed/);
});

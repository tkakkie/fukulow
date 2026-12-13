import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { measureBlock } from './block.ts';
import type { Fixture } from './fixture.ts';
import { plan } from './plan.ts';
import type { Stack } from './stack.ts';
import { writer } from './writer.ts';

const origin = 'http://127.0.0.1:8080';
const uuid = 'deadbeef-0000-4000-8000-000000000001';

function fakeWriter(t: TestContext, ready: boolean) {
  const kit = mkdtempSync(join(import.meta.dirname, '.writer-test-'));
  t.after(() => rmSync(kit, { recursive: true, force: true }));
  const out = join(kit, 'out');
  const dir = join(out, 'block');
  mkdirSync(dir, { recursive: true });
  const observation = join(kit, 'observed.json');
  writeFileSync(join(kit, 'writer'), `#!/usr/bin/env node
    import { readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const [origin, fixturePath] = process.argv.slice(2);
    const json = readFileSync(fixturePath, 'utf8');
    const tokens = JSON.parse(json).lanes.map(lane => lane.identity.token);
    const out = ${JSON.stringify(out)};
    const leaks = readdirSync(out, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && tokens.some(token =>
        readFileSync(join(entry.parentPath, entry.name)).includes(token)))
      .map(entry => entry.name);
    const record = ${JSON.stringify(observation)};
    writeFileSync(record + '.tmp', JSON.stringify({ origin, fixturePath, json, leaks, fifo: statSync(fixturePath).isFIFO() }));
    renameSync(record + '.tmp', record);
    if (${ready}) console.log('READY');
    process.stdin.on('data', data => {
      if (data.toString() !== '1234\\n') process.exitCode = 1;
    });
  `, { mode: 0o700 });
  const readObservation = () => JSON.parse(readFileSync(observation, 'utf8')) as {
    origin: string; fixturePath: string; json: string; leaks: string[]; fifo: boolean;
  };
  return { kit, dir, out, readObservation, async launched() {
    const signal = AbortSignal.timeout(5000);
    for (;;) {
      try { return readObservation(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await delay(10, undefined, { signal });
    }
  } };
}

test('native writer receives the exact fixture through EOF before reading the start command', async t => {
  const fake = fakeWriter(t, true);
  const json = JSON.stringify({ organization: uuid, generation: uuid, lanes: [
    { identity: { member: uuid, token: 'test-session-token' }, slots: [{ body: '通知'.repeat(14_000) }] },
  ] });
  const child = writer(fake.kit, origin, json, AbortSignal.timeout(5000));
  try {
    await child.ready();
    const observed = fake.readObservation();
    assert.equal(observed.origin, origin);
    assert.ok(observed.json === json, 'writer must receive the fixture byte for byte');
    child.start(1234);
    await child.done;
  } finally { await child.close(); }
});

for (const abort of [false, true]) {
  test(`block credentials stay off disk during launch${abort ? ' and on signal abort' : ''}`, async t => {
    const fake = fakeWriter(t, !abort);
    const stop = new AbortController();
    const reason = new Error('Test interrupted the writer launch');
    const block = plan('smoke').find(block => block.cell === 'burst')!;
    const queries: string[] = [];
    const stack: Stack = {
      setupToken: 'test-setup-token',
      start: () => ({ origin, direct: origin, cgroup: '' }),
      sql(query) { queries.push(query); return uuid; },
      verify: () => { throw new Error('Unexpected stack placement check'); },
      accessLog: () => { throw new Error('Unexpected access log read'); },
      close() {},
    };
    t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 201 }));
    const options = { ...fake, block, stack, owner: 'test', signal: stop.signal,
      chromium: { get browser(): never { throw new Error('Test stopped before browser setup'); }, affinity: async () => {}, async close() {} },
      guard() {}, record() { throw new Error('Test stopped after writer placement'); },
      recordSetupFailure() { assert.fail('Unexpected page setup failure'); } };
    const measured = measureBlock(options);
    const failed = assert.rejects(measured, abort ? reason :
      /Native writer placement|ENOENT.*\/proc\/|Test stopped after writer placement/);
    void failed.catch(() => {});
    let observed;
    try { observed = await fake.launched(); }
    finally { if (abort) stop.abort(reason); }
    await failed;
    // The fake scans before READY, where a SIGKILL could leave a named fixture behind.
    assert.deepEqual(observed.leaks, [], 'credential file existed before writer launch completed');
    assert.match(observed.fixturePath, /^\/dev\/fd\/\d+$/);
    assert.equal(observed.fifo, true);
    const { lanes } = JSON.parse(observed.json) as Fixture['bot'];
    assert.ok(lanes.length > 0);
    const sql = queries.join('\n');
    for (const { identity: { token } } of lanes) {
      assert.ok(!sql.includes(token), 'fixture SQL must only receive the session token hash');
      assert.ok(sql.includes(createHash('sha256').update(token).digest('hex')));
    }
    for (const entry of readOutput(fake.out)) {
      assert.ok(lanes.every(lane => !entry.includes(lane.identity.token)), 'credential survived block shutdown');
    }
  });
}

function readOutput(out: string) {
  return readdirSync(out, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name)));
}

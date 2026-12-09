import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.ts';
import { refillLaunchReady } from './refill-process.ts';
import { refillScript, runWarmedRefill } from './refill-warmup.ts';

test('both arms prepare and warm the fixed refill workload before opening the timed bracket', () => {
  const { readers, discardedWarmupsPerReaderPerBlock } = config.replay;
  for (const arm of ['A', 'B']) {
    const prepare = ['PREPARE refill AS ' + arm, 'PREPARE recipients AS ' + arm];
    const queries = ['EXECUTE refill', 'EXECUTE recipients'];
    const lines = refillScript(prepare, queries).trimEnd().split('\n');
    const boundary = lines.findIndex(line => line.startsWith('\\shell'));
    assert.deepEqual(lines.slice(0, boundary), ['\\if :replay_iteration = 0', ...prepare,
      ...Array.from({ length: readers * discardedWarmupsPerReaderPerBlock }, () => queries).flat()]);
    assert.equal(lines[boundary], '\\shell printf \'%s\\n\' replay-refill-warmed && read reply && test "$reply" = start');
    assert.deepEqual(lines.slice(boundary + 1), ['\\else', ...queries, '\\endif', '\\set replay_iteration :replay_iteration + 1']);
  }
});

function refillChild(t: TestContext, mode: string) {
  const dir = mkdtempSync(join(tmpdir(), 'refill-test-'));
  const path = join(dir, 'run');
  const executable = join(dir, 'docker');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The fake container waits for an independent stop command even after stdin closes.
  writeFileSync(executable, `#!/bin/sh
if [ "$2" != -i ]; then
  mode=$2
  path=$7
  printf '%s\\n' cleanup >> "$path-events"
  : > "$path-stop"
  while [ ! -f "$path-exited" ]; do sleep 0.01; done
  [ "$mode" != cleanup-error ]
  exit
fi
mode=$3
path=$8
mark() { printf '%s\\n' "$1" >> "$path-events"; }
trap 'touch "$path-exited"' EXIT
printf '%s\\n' '${refillLaunchReady}'
read -r reply && [ "$reply" = launch ] || exit 8
mark launched
[ "$mode" != early-zero ] || exit 0
[ "$mode" != early-error ] || exit 7
if [ "$mode" != warm-blocked ]; then
  mark warmed
  printf '%s\\n' replay-refill-warmed
  if [ "$mode" = exit-during-prepare ]; then
    while ! grep -qx prepare "$path-events"; do sleep 0.01; done
    exit 6
  fi
  if ! read -r reply; then mark eof; exit 1; fi
  [ "$reply" = start ] || exit 9
  mark timed
  [ "$mode" != normal ] || exit 0
fi
while [ ! -f "$path-stop" ]; do sleep 0.01; done
exit 137
`, { mode: 0o700 });
  const events = () => existsSync(path + '-events') ? readFileSync(path + '-events', 'utf8').trim().split('\n') : [];
  const mark = (event: string) => appendFileSync(path + '-events', event + '\n');
  const waitFor = async (event: string) => {
    const deadline = performance.now() + 2_000;
    while (!events().includes(event) && performance.now() < deadline) await delay(10);
    assert.ok(events().includes(event), `missing event: ${event}`);
  };
  const run = (prepare: (signal: AbortSignal) => Promise<void> = async () => { mark('prepare'); },
    signal?: AbortSignal, timeoutMs = 2_000,
    before = () => mark('before')) =>
    runWarmedRefill(mode, path, [], prepare, before, () => mark('after'), { executable, timeoutMs, signal });
  return { run, events, mark, waitFor };
}

test('refill waits for qualification before starting the timed bracket', async t => {
  const child = refillChild(t, 'normal');
  const result = await child.run(async () => {
    assert.deepEqual(child.events(), ['launched', 'warmed']);
    child.mark('prepare');
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(child.events(), ['launched', 'warmed', 'prepare', 'before', 'timed', 'after']);
});

for (const phase of ['qualify', 'before', 'cleanup-error'] as const) {
  test(`refill preserves the original error when ${phase === 'cleanup-error' ? 'cleanup also fails' : phase + ' throws'}`, async t => {
    const child = refillChild(t, phase);
    const failure = new Error('original failure');
    await assert.rejects(child.run(async () => {
      if (phase !== 'before') throw failure;
      child.mark('prepare');
    }, undefined, 2_000, () => { throw failure; }), error => error === failure);
    assert.deepEqual(child.events(), ['launched', 'warmed', ...(phase === 'before' ? ['prepare'] : []), 'eof', 'cleanup']);
  });
}

for (const [mode, code] of [['early-error', 7], ['early-zero', null]] as const) {
  test(`refill reports ${code} when the child exits before readiness (${mode})`, async t => {
    const child = refillChild(t, mode);
    assert.equal((await child.run()).exitCode, code);
    assert.deepEqual(child.events(), ['launched', 'cleanup']);
  });
}

test('child exit after warm-up aborts pending preparation before returning its exit code', async t => {
  const child = refillChild(t, 'exit-during-prepare');
  const result = await child.run(async signal => {
    const aborted = new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
    child.mark('prepare');
    await aborted;
    child.mark('prepare-aborted');
    await delay(50);
    child.mark('prepare-settled');
    signal.throwIfAborted();
  });
  assert.equal(result.exitCode, 6);
  assert.deepEqual(child.events(), ['launched', 'warmed', 'prepare', 'prepare-aborted', 'prepare-settled', 'cleanup']);
});

for (const [mode, blockedAt] of [['warm-blocked', 'launched'], ['timed-blocked', 'timed']] as const) {
  test(`refill stops the container process on timeout during ${mode}`, async t => {
    const child = refillChild(t, mode);
    const result = await child.run(undefined, undefined, 500);
    assert.equal(result.exitCode, null);
    assert.deepEqual(child.events(), blockedAt === 'launched' ? ['launched', 'cleanup'] :
      ['launched', 'warmed', 'prepare', 'before', 'timed', 'after', 'cleanup']);
  });

  test(`refill stops the container process on abort during ${mode}`, async t => {
    const child = refillChild(t, mode);
    const abort = new AbortController();
    const failure = new Error('cancelled refill');
    const run = child.run(undefined, abort.signal);
    const rejected = assert.rejects(run, error => error === failure);
    await child.waitFor(blockedAt);
    abort.abort(failure);
    await rejected;
    assert.deepEqual(child.events(), blockedAt === 'launched' ? ['launched', 'cleanup'] :
      ['launched', 'warmed', 'prepare', 'before', 'timed', 'cleanup']);
  });
}

test('aborting qualification closes the refill without opening the bracket', async t => {
  const child = refillChild(t, 'qualify');
  const abort = new AbortController();
  const failure = new Error('cancelled qualification');
  const run = child.run(() => {
    child.mark('prepare');
    return new Promise(() => {});
  }, abort.signal);
  const rejected = assert.rejects(run, error => error === failure);
  await child.waitFor('prepare');
  abort.abort(failure);
  await rejected;
  assert.deepEqual(child.events().filter(event => event !== 'eof'), ['launched', 'warmed', 'prepare', 'cleanup']);
});

test('an already aborted refill never spawns the executable', async t => {
  const child = refillChild(t, 'normal');
  const failure = new Error('already aborted');
  await assert.rejects(child.run(undefined, AbortSignal.abort(failure)), error => error === failure);
  assert.deepEqual(child.events(), []);
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';
import { docker } from '../slice5/stack.ts';
import { count } from './counters.ts';
import type { ownership } from './ownership.ts';
import { k6Image } from './stack.ts';
import { requestPrefix, sendRecorder } from './residual-traffic.ts';

export function parseTraffic(stdout: string, offered: number) {
  const lines = stdout.split('\n').filter(line => line.startsWith('STAGE_W_RESULT '));
  assert.equal(lines.length, 1, 'missing or duplicate k6 result');
  const row = JSON.parse(lines[0].slice('STAGE_W_RESULT '.length));
  const attempted = count(row.attempted, 'attempts'), accepted = count(row.accepted, 'ACKs');
  const acceptedInWindow = count(row.acceptedInWindow, 'in-window ACKs');
  assert.equal(count(row.iterations, 'k6 completed iterations'), attempted, 'unsettled Send iterations');
  const dropped = row.dropped === undefined ? 0 : count(row.dropped, 'k6 drops');
  const scheduled = attempted + dropped;
  // k6 can schedule one more iteration at the duration boundary.
  assert.ok(scheduled === offered || scheduled === offered + 1, 'k6 attempts and drops do not match offered count');
  assert.ok(accepted > 0 && acceptedInWindow <= accepted && accepted <= attempted && row.ackCount === accepted, 'incomplete ACKs');
  const {p50, p95, p99} = row;
  assert.ok([p50, p95, p99].every(ms => Number.isFinite(ms) && ms >= 0) && p50 <= p95 && p95 <= p99, 'unreadable ACK quantiles');
  return {attempted, accepted, acceptedInWindow, dropped, p50: p50 as number, p95: p95 as number, p99: p99 as number};
}

export async function prepareTraffic(resources: ReturnType<typeof ownership>, network: string, dir: string, bodies: string,
  input: {organization: string; channels: string[]; token: string; rate: number; seconds: number; walArrivalMs?: number; residual?: boolean},
  verify: (id: string, role: 'client') => void, signal: AbortSignal) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const {token, ...spec} = input;
  writeFileSync(join(dir, 'send.json'), JSON.stringify(spec), {flag: 'wx', mode: 0o600});
  const gate = join(dir, 'start');
  const timed = input.residual ? ['--out', 'json=/recording/k6-raw.ndjson', '--system-tags', 'name,scenario'] : [];
  const address = '127.0.0.1';
  const port = '6565';
  const id = await resources.create('container', ['--pull', 'never', '--network', network, ...containerCpuArgs('client'),
    '--mount', `type=bind,source=${root},target=/work,readonly`, '--mount', `type=bind,source=${dir},target=/inputs,readonly`,
    ...(input.residual ? ['--mount', `type=bind,source=${dir},target=/recording`, '--log-driver', 'none'] : []),
    '--mount', `type=bind,source=${bodies},target=/bodies.json,readonly`,
    '--user', `${process.getuid!()}:${process.getgid!()}`, '-e', `STAGE_W_TOKEN=${token}`, '-p', `${address}::${port}`, '--entrypoint', '/bin/sh',
    k6Image, '-c', 'while [ ! -f /inputs/start ]; do sleep 0.05; done; exec k6 "$@"', 'k6',
    'run', '--paused', '--address', `0.0.0.0:${port}`, '--quiet', '--log-format', 'raw', '--log-output', 'stdout',
    ...timed, '/work/load/diag-1318/send-k6.ts']);
  let output = '', starts = 0, recordError: unknown;
  const recorder = input.residual ? sendRecorder(join(dir, 'sends.ndjson')) : undefined;
  const child = spawn('docker', ['start', '--attach', id], {signal, stdio: ['ignore', 'pipe', 'inherit']});
  let begin!: (start: number) => void;
  let noStart!: (error: unknown) => void;
  const start = new Promise<number>((resolve, reject) => { begin = resolve; noStart = reject; });
  void start.catch(() => {});
  createInterface({input: child.stdout}).on('line', line => {
    if (recorder && line.startsWith(requestPrefix)) {
      try {
        assert.ok(recorder.sends.length < input.rate * input.seconds, 'too many Send records');
        recorder.add(line.slice(requestPrefix.length));
      } catch (error) { recordError ??= error; }
      return;
    }
    if (!input.residual || output.length < 2 ** 20 || /^(STAGE_W_START |WAL_CHECK_RESULT )/.test(line)) output += line + '\n';
    const match = /^STAGE_W_START (\d+)$/.exec(line);
    if (match) { starts++; begin(Number(match[1])); }
  });
  const result = new Promise<string>((resolve, reject) => {
    child.once('error', e => { noStart(e); reject(e); });
    child.once('close', code => {
      if (recordError) reject(recordError);
      else if (code === 0 && starts === 1) resolve(output);
      else {
        const error = new Error('k6 failed or omitted its scenario start');
        noStart(error);
        reject(error);
      }
    });
  });
  void result.catch(() => {});
  for (let i = 0; i < 100; i++) {
    signal.throwIfAborted();
    if (docker('inspect', '--format', '{{.State.Running}}', id) === 'true') {
      verify(id, 'client');
      const endpoint = docker('port', id, port + '/tcp');
      assert.match(endpoint, /^127\.0\.0\.1:\d+$/, 'unreadable k6 control port');
      const url = `http://${endpoint}/v1/status`;
      writeFileSync(gate, '', {flag: 'wx'});
      const initSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      await Promise.race([waitForK6(url, initSignal), result.then(() => {
        throw new Error('k6 exited before the window was released');
      })]);
      return {id, start, result, sends: recorder?.sends ?? [], checkRecorder() { if (recordError) throw recordError; }, async release() {
        const res = await fetch(url, {
          method: 'PATCH', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({data: {type: 'status', id: 'default', attributes: {paused: false}}}),
        });
        assert.ok(res.ok && (await k6Status(res)).paused === false, 'k6 did not resume');
      }};
    }
    await sleep(50, undefined, {signal});
  }
  throw new Error('k6 placement gate failed');
}

async function k6Status(response: Response) {
  const body = await response.json() as {data: {attributes: {
    status: number; paused: boolean; running: boolean; stopped: boolean;
  }}};
  return body.data.attributes;
}

export async function waitForK6(url: string, signal: AbortSignal, request = fetch) {
  for (;;) {
    signal.throwIfAborted();
    const res = await request(url, {signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)])}).catch(() => undefined);
    if (res?.ok) {
      const status = await k6Status(res);
      // k6 2.4.0 exposes the API before Init. Status 4 is PausedBeforeRun, after VUs and executors initialize.
      assert.ok(status.paused === true && status.running === false && status.stopped === false, 'k6 left the startup gate');
      if (status.status === 4) return;
    }
    await sleep(100, undefined, {signal});
  }
}

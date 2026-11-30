import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { onOutputMarker, type RunChild } from '../../slice5/child.ts';
import type { Seeded, Stack } from '../../slice5/stack.ts';
import { runPlacedClient, type VerifyPlacement } from '../../slice5/ubuntu-placement.ts';
import { bodies, classification, type Body } from './config.ts';

export const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export type Attempt = { iteration: number; key: string; status: number; startedMs: number; elapsedMs: number;
  id?: string; responseKey?: string; errorCode?: number; retryAfter?: string; error?: string };

export type ClientResult = { iterations: number; dropped: number; attempts: Attempt[] };

function markedRows<T>(log: string, marker: string): T[] {
  const prefix = `DIAGNOSTIC_515_SEND_${marker} `;
  return log.split('\n').filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)));
}

export function parseClient(stdout: string, stderr: string): ClientResult {
  const summaries = markedRows<Omit<ClientResult, 'attempts'>>(stdout, 'CLIENT');
  if (summaries.length !== 1) throw new Error('Missing or duplicate k6 send summary');
  return { ...summaries[0], attempts: markedRows<Attempt>(stderr, 'ATTEMPT').sort((a, b) => a.iteration - b.iteration) };
}

export function checkClient(result: ClientResult, expected?: number) {
  const { attempts, iterations, dropped } = result;
  const min = expected === undefined ? 1 : Math.ceil(expected * 0.95);
  const max = expected === undefined ? Infinity : expected + 1;
  if (dropped !== 0 || iterations !== attempts.length || !iterations || iterations < min || iterations > max)
    throw new Error(`k6 send counts differ (iterations ${iterations}, log rows ${attempts.length}, dropped ${dropped}, expected ${expected === undefined ? 'closed loop' : `${min}–${max}`})`);
  if (new Set(attempts.map(a => a.key)).size !== iterations || attempts.some((a, i) =>
    a.iteration !== i || !uuidPattern.test(a.key) || ![a.elapsedMs, a.startedMs].every(n => Number.isFinite(n) && n >= 0)))
    throw new Error('Malformed k6 attempts');
  const failed = attempts.filter(a => a.status !== 201 || !a.id || !uuidPattern.test(a.id) || a.responseKey !== a.key);
  if (failed.length) throw new Error(`${failed.length} k6 sends failed or returned mismatched identifiers`);
}

export function configureClient(dir: string, seeded: Seeded, body: Body) {
  const data = { organization: seeded.organization, channel: seeded.channels[0], body: bodies[body] };
  writeFileSync(resolve(dir, 'data.json'), JSON.stringify(data), { mode: 0o600 });
  writeFileSync(resolve(dir, 'tokens.json'), JSON.stringify(seeded.tokens), { mode: 0o600 });
}

export async function runClient(o: { name: string; dir: string; out: string; stack: Stack; image: string; seconds: number; rate: number;
  run: RunChild; verify: VerifyPlacement; onStart?: () => void }) {
  const result = await runPlacedClient({
    name: o.name, dir: o.dir, image: o.image, run: o.run, verify: o.verify, timeoutMs: (o.seconds + 50) * 1000,
    options: ['--network', o.stack.network, '-v', `${resolve('.')}:/work:ro`, '-v', `${o.dir}:/fixture:ro`, '-w', '/work',
      '--user', `${process.getuid!()}:${process.getgid!()}`, '-e', 'BASE_URL=http://app:8080',
      '-e', `PROBE_SECONDS=${o.seconds}`, '-e', `PROBE_RATE=${o.rate}`],
    argv: ['k6', 'run', '--quiet', '--log-format=raw', '--log-output=stderr', 'load/sql-probes/515-send/client-k6.ts'],
    onOutput: o.onStart && onOutputMarker('DIAGNOSTIC_515_SEND_STARTED', o.onStart),
  });
  writeFileSync(resolve(o.out, `DIAGNOSTIC-${o.onStart ? 'measured' : 'warmup'}-k6.log`),
    `${classification} #515 send probe\n${result.stdout}\n${result.stderr}\n`);
  if (result.code !== 0 || result.timedOut) throw new Error(`k6 send generator failed (exit ${result.code})`);
  return parseClient(result.stdout, result.stderr);
}

import { readFileSync, writeFileSync } from 'node:fs';
import { checkBody, type BodyEvidence, type FixtureList, type Variant } from './body.ts';
import type { HttpMember } from './members.ts';
import { latency } from './stats.ts';

type List = { url: string; fixture: FixtureList; variant: Variant };
export type Reader = List & { token: string };
export type Sample = [status: number | null, ms: number, decodedBytes: number | null, error?: 'timeout' | 'transport'];
export type HttpWindow = { clients: number; duration: number; completedInWindow: number; warmups: number; serial: number };

export async function getList(reader: Pick<Reader, 'url' | 'token'>, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const start = performance.now();
  let status: number | null = null;
  try {
    const response = await fetch(reader.url, { headers: { Authorization: 'Bearer ' + reader.token, 'Accept-Encoding': 'identity' },
      redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    status = response.status;
    const body = Buffer.from(await response.arrayBuffer());
    return { sample: [status, performance.now() - start, body.length] as Sample, body };
  } catch {
    signal?.throwIfAborted();
    return { sample: [status, performance.now() - start, null, timeout.aborted ? 'timeout' : 'transport'] as Sample };
  }
}

export const is2xx = (status: number | null) => status !== null && status >= 200 && status < 300;

export function sampleHttp(list: List, members: HttpMember[], window: Omit<HttpWindow, 'completedInWindow'>, signal?: AbortSignal) {
  return sampleRequests(list.url, members, window, body => checkBody(body, list.fixture, list.variant), signal);
}

export async function sampleRequests<T>(url: string, members: HttpMember[], window: Omit<HttpWindow, 'completedInWindow'>,
  check: (body: Buffer) => T, signal?: AbortSignal, bodyStatus = is2xx) {
  let completedInWindow = 0;
  const end = performance.now() + window.duration * 1000;
  const memberSamples = await Promise.all(members.map(async ({ memberId, token }) => {
    const problems = new Set<string>();
    const bodies = new Map<string, T>();
    let previous: Buffer | undefined;
    const request = async () => {
      const { sample, body } = await getList({ url, token }, signal);
      if (body && bodyStatus(sample[0]) && !previous?.equals(body)) {
        previous = body;
        try {
          const evidence = check(body);
          bodies.set(JSON.stringify(evidence), evidence);
        } catch (error) { problems.add(String(error)); }
      }
      return sample;
    };

    const warmups: Sample[] = [], samples: Sample[] = [];
    for (let i = 0; i < window.warmups; i++) warmups.push(await request());
    for (let i = 0; i < window.serial; i++) samples.push(await request());
    if (window.duration) {
      while (performance.now() < end) {
        const sample = await request();
        samples.push(sample);
        if (performance.now() <= end && is2xx(sample[0]) && !sample[3]) completedInWindow++;
      }
    }
    return { memberId, warmups, samples, bodies: [...bodies.values()], problems: [...problems] };
  }));
  return { memberSamples, completedInWindow };
}

export function summarizeHttp<T>(raw: Awaited<ReturnType<typeof sampleRequests<T>>>, window: Pick<HttpWindow, 'clients' | 'duration'>,
  bodyStatus = is2xx, latencyStatus?: (status: number | null) => boolean) {
  const statuses: Record<string, number> = {};
  let failures = 0;
  let warmupCount = 0;
  const memberResults = raw.memberSamples.map(({ memberId, warmups, samples, bodies, problems }) => {
    let successes = 0;
    for (const [status, , , error] of [...warmups, ...samples]) {
      const outcome = error ?? String(status);
      statuses[outcome] = (statuses[outcome] ?? 0) + 1;
      if (error || !is2xx(status)) failures++;
      else if (bodyStatus(status)) successes++;
    }
    warmupCount += warmups.length;
    return { memberId, sampleCount: samples.length, successes, bodies, problems };
  });
  const samples = raw.memberSamples.flatMap(row => row.samples);
  const bad200 = samples.filter(sample => sample[0] !== 200 || sample[3]).length;
  const timings = (latencyStatus ? samples.filter(([status, , , error]) => !error && latencyStatus(status)) : samples)
    .map(sample => sample[1]);
  return { ...window, sampleCount: samples.length, warmupCount, failures, bad200,
    statuses,
    latency: timings.length ? latency(timings) : null,
    tps: window.duration ? raw.completedInWindow / window.duration : null, memberResults };
}
export type HttpResult<T = BodyEvidence> = ReturnType<typeof summarizeHttp<T>>;

if (import.meta.main) {
  const [input, output] = process.argv.slice(2);
  const { list, members, window } = JSON.parse(readFileSync(input, 'utf8'));
  const raw = await sampleHttp(list, members, window);
  writeFileSync(output, JSON.stringify(raw) + '\n', { mode: 0o600, flag: 'wx' });
}

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Agent } from 'node:http';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import type { startStartupProxy } from '../../web/scripts/first-paint-startup-fault.ts';
import { httpRead, openProxySession, proxyRead } from './http.ts';
import { channel, endpoints, replayEndpoints, requestPath, routes, timingEndpoints,
  type Arm, type Endpoint, type Replay, type TimingReplay } from './plan.ts';
import { parseCaddyLog } from './timing-caddy.ts';
import { joinTiming } from './timing-join.ts';
import { timingProxyRecord, type TimingProxyRecord } from './timing-proxy.ts';

export type StartProxy = typeof startStartupProxy;
type Navigation = ReturnType<Awaited<ReturnType<StartProxy>>['beginNavigation']>;
type ProxyRecord = Navigation['proxyRequests'][number];
export type RequestSample = {
  endpoint: Endpoint;
  start: number;
  headers: number;
  end: number;
  bytes: number;
  proxy?: ProxyRecord;
  timing?: Awaited<ReturnType<typeof httpRead>>['timing'];
};
export type Sample = Replay & { round: number; warmup: boolean; requests: RequestSample[] };

function finishCapture(nav: Navigation, route: Replay['route'], requests: RequestSample[]) {
  const capture = nav.end();
  if (requests.length === 0) return;
  assert.equal(capture.heldRequests, 0);
  assert.deepEqual(capture.transportErrors, []);
  assert.equal(capture.proxyRequests.length, requests.length);
  for (const request of requests) {
    const path = requestPath(route, request.endpoint);
    const match = capture.proxyRequests.find((candidate) => candidate.path === path);
    assert.ok(match && match.method === 'GET' && match.status === 200 && match.outcome === 'response' &&
      match.upstreamMs !== null && Number.isFinite(match.upstreamMs) && match.upstreamMs >= 0,
      `Missing completed proxy record for ${path}`);
    request.proxy = match;
  }
}

export async function replayer(input: { direct: URL; caddy: URL; cookie: string }, arm: Arm, startProxy: StartProxy,
  signal: AbortSignal) {
  const proxy = await startProxy(input.caddy, { kind: 'none' });
  const agent = new Agent({ keepAlive: true, maxSockets: 3 });
  try {
    const session = await openProxySession(new URL(proxy.origin), signal);
    async function direct(route: Replay['route'], endpoint: Endpoint, capture = false, paced = false, timing = false) {
      const read = await httpRead(input.direct, requestPath(route, endpoint),
        { cookie: input.cookie, capture, paced, signal, timing }, agent);
      assert.equal(read.status, 200, `Direct ${route} ${endpoint}`);
      assert.ok(read.bytes > 0, `Empty body for direct ${route} ${endpoint}`);
      return read;
    }
    return {
      direct,
      async preflight(options?: { timing: 'on'; logPath: string } | { timing: 'off' }) {
        const timing = options?.timing;
        for (const route of routes) {
          const reads = timing ? [...timingEndpoints.A, ...timingEndpoints.Aprime] : endpoints(arm);
          for (const endpoint of reads) {
            const { body, timing: observed } = await direct(route, endpoint, true, false, !!timing);
            if (timing === 'on' && (!observed?.requestId || !observed.app)) {
              throw new Error('Missing or malformed timing preflight headers');
            }
            if (timing === 'off' && observed?.present) throw new Error('Timing headers present on the off stack');
            const json = JSON.parse(body ?? '');
            if (endpoint === 'T' || endpoint === 'startup') {
              assert.equal(json.timeline?.channel_id, channel, `${arm} ${route} resolved a different Channel`);
              assert.ok(json.timeline.page && json.timeline.authors, 'Missing Timeline page or authors');
            }
            if (endpoint === 'L' || endpoint === 'startup') assert.equal(json.channel_list?.channels?.length, 50);
            if (endpoint === 'L') assert.equal(json.timeline, null);
          }
          if (timing) continue;
          await this.replay({ arm, route, target: 'caddy', mode: 'parallel', drain: 'fast' });
          await this.replay({ arm, route, target: 'caddy', mode: 'parallel', drain: 'paced' });
          await this.replay({ arm, route, target: 'direct', mode: 'parallel', drain: 'paced' });
        }
        if (!options) return;

        const row = { arm: 'A', route: 'root', target: 'caddy', mode: 'startup', drain: 'fast', timing: options.timing } as const;
        const captured: TimingProxyRecord[] = [];
        const requests = await this.replay(row, (records) => captured.push(...records));
        if (options.timing === 'off') {
          assert.equal(requests[0].timing?.present, false, 'Timing headers present on the off Caddy path');
          return;
        }

        // Caddy can finish writing the access log after the client has drained the response.
        const logSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
        const id = requests[0].timing?.requestId;
        assert.ok(id, 'Caddy preflight response has no request id');
        let contents = await readFile(options.logPath, { encoding: 'utf8', signal: logSignal });
        // Wait for the preflight's own complete row, not just any complete line.
        while (!contents.endsWith('\n') || !contents.includes(id)) {
          await delay(25, undefined, { signal: logSignal });
          contents = await readFile(options.logPath, { encoding: 'utf8', signal: logSignal });
        }
        const { records, invalidLines } = parseCaddyLog(contents);
        assert.equal(invalidLines, 0, 'Invalid Caddy preflight access-log schema');
        const [joined] = joinTiming([{ ...row, round: -1, warmup: true, requests }], captured, records);
        assert.equal(joined.joined, 1, 'Caddy preflight request did not join');
      },
      async replay(row: Replay | TimingReplay, captureTimingProxy?: (rows: TimingProxyRecord[]) => void): Promise<RequestSample[]> {
        signal.throwIfAborted();
        const nav = row.target === 'caddy' ? proxy.beginNavigation() : undefined;
        const paced = row.drain === 'paced';
        const timing = 'timing' in row;
        const requests: RequestSample[] = [];
        const read = async (endpoint: Endpoint): Promise<RequestSample> => {
          const path = requestPath(row.route, endpoint);
          const result = nav ? await proxyRead(session, path, { cookie: input.cookie, paced, signal, timing }) :
            await direct(row.route, endpoint, false, paced, timing);
          assert.equal(result.status, 200, `${row.target} ${path}`);
          assert.ok(result.bytes > 0, `Empty body for ${path}`);
          return { endpoint, start: result.start, headers: result.headers, end: result.end, bytes: result.bytes,
            ...(timing ? { timing: result.timing } : {}) };
        };
        let requestFailure: { error: unknown } | undefined;
        try {
          if (row.mode === 'parallel') {
            for (const result of await Promise.allSettled(replayEndpoints(row).map(read))) {
              if (result.status === 'rejected') throw result.reason;
              requests.push(result.value);
            }
          } else {
            for (const endpoint of replayEndpoints(row)) requests.push(await read(endpoint));
          }
          if (nav) await setImmediate();
        } catch (error) {
          requestFailure = { error };
          throw error;
        } finally {
          if (nav) {
            try {
              if (timing) {
                const capture = nav.end();
                assert.equal(capture.heldRequests, 0, 'Timing replay retained proxy requests');
                if (capture.transportErrors.length) throw new Error('Timing replay proxy transport failed');
                captureTimingProxy?.(capture.proxyRequests.flatMap(timingProxyRecord));
              } else {
                finishCapture(nav, row.route, requests);
              }
            } catch (error) {
              if (!requestFailure) throw error;
              const original = requestFailure.error;
              throw new AggregateError([original, error], `${String(original)} | Proxy capture: ${String(error)}`);
            }
          }
        }
        return requests;
      },
      async close() {
        agent.destroy();
        session.destroy();
        await proxy.close();
      },
    };
  } catch (error) {
    agent.destroy();
    await proxy.close();
    throw error;
  }
}

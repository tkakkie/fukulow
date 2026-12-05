import assert from 'node:assert/strict';
import { Agent } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import type { startStartupProxy } from '../../web/scripts/first-paint-startup-fault.ts';
import { httpRead, openProxySession, proxyRead } from './http.ts';
import { channel, endpoints, requestPath, routes, type Arm, type Endpoint, type Replay } from './plan.ts';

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
    async function direct(route: Replay['route'], endpoint: Endpoint, capture = false, paced = false) {
      const read = await httpRead(input.direct, requestPath(route, endpoint),
        { cookie: input.cookie, capture, paced, signal }, agent);
      assert.equal(read.status, 200, `Direct ${route} ${endpoint}`);
      assert.ok(read.bytes > 0, `Empty body for direct ${route} ${endpoint}`);
      return read;
    }
    return {
      direct,
      async preflight() {
        for (const route of routes) {
          for (const endpoint of endpoints(arm)) {
            const { body } = await direct(route, endpoint, true);
            const json = JSON.parse(body ?? '');
            if (endpoint === 'T' || endpoint === 'startup') {
              assert.equal(json.timeline?.channel_id, channel, `${arm} ${route} resolved a different Channel`);
              assert.ok(json.timeline.page && json.timeline.authors, 'Missing Timeline page or authors');
            }
            if (endpoint === 'L' || endpoint === 'startup') assert.equal(json.channel_list?.channels?.length, 50);
            if (endpoint === 'L') assert.equal(json.timeline, null);
          }
          await this.replay({ arm, route, target: 'caddy', mode: 'parallel', drain: 'fast' });
          await this.replay({ arm, route, target: 'caddy', mode: 'parallel', drain: 'paced' });
          await this.replay({ arm, route, target: 'direct', mode: 'parallel', drain: 'paced' });
        }
      },
      async replay(row: Replay): Promise<RequestSample[]> {
        signal.throwIfAborted();
        const nav = row.target === 'caddy' ? proxy.beginNavigation() : undefined;
        const paced = row.drain === 'paced';
        const requests: RequestSample[] = [];
        const read = async (endpoint: Endpoint): Promise<RequestSample> => {
          const path = requestPath(row.route, endpoint);
          const result = nav ? await proxyRead(session, path, { cookie: input.cookie, paced, signal }) :
            await direct(row.route, endpoint, false, paced);
          assert.equal(result.status, 200, `${row.target} ${path}`);
          assert.ok(result.bytes > 0, `Empty body for ${path}`);
          return { endpoint, start: result.start, headers: result.headers, end: result.end, bytes: result.bytes };
        };
        let requestFailure: { error: unknown } | undefined;
        try {
          if (row.mode === 'parallel') {
            for (const result of await Promise.allSettled(endpoints(arm).map(read))) {
              if (result.status === 'rejected') throw result.reason;
              requests.push(result.value);
            }
          } else {
            for (const endpoint of row.mode === 'serial' ? endpoints(arm) : [row.mode]) requests.push(await read(endpoint));
          }
          if (nav) await setImmediate();
        } catch (error) {
          requestFailure = { error };
          throw error;
        } finally {
          if (nav) {
            try {
              finishCapture(nav, row.route, requests);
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

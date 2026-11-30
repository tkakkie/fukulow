import { nearestRank } from '../harness-core/nearest-rank.ts';
import { rates, seconds, type Rate } from './plan.ts';
import type { Lane } from './validity.ts';

const scenarioNames = ['send', 'reader', 'channels', 'topic0', 'topic1', 'topic2', 'topic3'] as const;
type Scenario = typeof scenarioNames[number];
type Response = { end: number; status: number; error: string; ms: number; timeout: boolean };
type Request = { lane: Scenario; start: number; response?: Response };
type Drop = { lane: Scenario; at: number; count: number };
const scenario = (s: unknown): s is Scenario => scenarioNames.includes(s as Scenario);
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

export function ledger() {
  const requests = new Map<string, Request>();
  let ready = false, complete = false, ceiling = false, failure = false, summary: unknown;
  function log(line: string) {
    if (/Insufficient VUs|reached .* active VUs and cannot initialize more/i.test(line)) ceiling = true;
    if (line === 'TOPIC_READY') { if (ready) throw new Error('Duplicate k6 ready marker'); ready = true; }
    if (line === 'TOPIC_COMPLETE') { if (complete) throw new Error('Duplicate k6 completion marker'); complete = true; }
    if (line.startsWith('TOPIC_SUMMARY ')) {
      if (summary) throw new Error('Duplicate k6 summary');
      summary = JSON.parse(line.slice('TOPIC_SUMMARY '.length));
    }
    if (line.startsWith('TOPIC_BEGIN ') || line.startsWith('TOPIC_END ')) {
      const begin = line.startsWith('TOPIC_BEGIN ');
      const [lane, index, at, status, error, ms, timeout] = JSON.parse(line.slice(line.indexOf(' ') + 1));
      if (!scenario(lane) || !integer(index) || !integer(at)) throw new Error('Malformed k6 request event');
      const key = `${lane}:${index}`, request = requests.get(key);
      if (begin) {
        if (request) throw new Error('Duplicate k6 request start');
        requests.set(key, { lane, start: at });
      } else {
        if (!request || request.response || at < request.start || !integer(status) || status > 599 ||
            typeof error !== 'string' || !Number.isFinite(ms) || ms < 0 || typeof timeout !== 'boolean')
          throw new Error('Missing or contradictory k6 request completion');
        request.response = { end: at, status, error, ms, timeout };
      }
    }
    if (/GoError:|TypeError:|ReferenceError:|SyntaxError:/.test(line)) failure = true;
  }
  function inFlight(at: number, sendOnly = false) {
    return [...requests.values()].filter(row => (!sendOnly || row.lane === 'send') && row.start < at &&
      // Date.now() floors to the millisecond, so a response stamped `at` may end after `at`; count it as in flight.
      (!row.response || row.response.end >= at)).length;
  }
  const startedBetween = (from: number, to: number) => [...requests.values()].filter(row => row.start >= from && row.start < to).length;
  const sendUnconfirmed = (end: number) => [...requests.values()].some(row =>
    row.lane === 'send' && row.start < end && (!row.response || row.response.status === 0 || row.response.timeout));

  function measure(start: number, end: number, ratesOfReads: { channels: number; reader: number }, rate: Rate, dropRows: Drop[]) {
    function lane(one: (name: Scenario) => boolean, offered?: number): Lane {
      const rows = [...requests.values()].filter(row => one(row.lane) && row.start >= start && row.start < end);
      const dropped = dropRows.filter(row => one(row.lane) && row.at >= start && row.at < end).reduce((n, r) => n + r.count, 0);
      const responses = new Map<string, Lane['responses'][number]>();
      const successful: number[] = [];
      let clientTimeouts = 0;
      for (const row of rows) {
        const { status = 0, error = 'unfinished', ms = 0, timeout = false } = row.response ?? {};
        if (timeout) clientTimeouts++;
        const key = JSON.stringify([status, error]);
        const entry = responses.get(key);
        if (entry) entry.count++;
        else responses.set(key, { status, error, count: 1 });
        if (row.lane === 'send' ? status === 201 : status >= 200 && status < 300 && !error) successful.push(ms);
      }
      successful.sort((a, b) => a - b);
      const quantile = (fraction: number) => nearestRank(successful, fraction, 'none') ?? null;
      return { offered: offered ?? rows.length, attempted: rows.length, dropped, accepted: successful.length, clientTimeouts,
        p50: quantile(0.50), p95: quantile(0.95), p99: quantile(0.99), responses: [...responses.values()] };
    }
    return {
      send: lane(name => name === 'send', rates[rate] * seconds.window),
      channels: lane(name => name === 'channels', ratesOfReads.channels),
      topics: lane(name => name.startsWith('topic')),
      reader: lane(name => name === 'reader', ratesOfReads.reader),
      topicReaders: scenarioNames.filter(name => name.startsWith('topic')).map(name => lane(laneName => laneName === name)),
    };
  }
  return { log, inFlight, startedBetween, sendUnconfirmed, measure, get ready() { return ready; }, get complete() { return complete; },
    get ceiling() { return ceiling; }, get failure() { return failure; }, get summary() { return summary; },
    get count() { return requests.size; }, get completed() { return [...requests.values()].filter(row => row.response).length; } };
}

export function dropPoints(lines: Iterable<string>) {
  const drops: Drop[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.type !== 'Point' || row.metric !== 'dropped_iterations') continue;
    const lane = row.data?.tags?.scenario, at = Date.parse(row.data?.time), count = row.data?.value;
    if (!scenario(lane) || !integer(at) || !integer(count)) throw new Error('Malformed dropped-iteration evidence');
    drops.push({ lane, at, count });
  }
  return drops;
}

import { sleep } from 'k6';
import execution from 'k6/execution';
import http, { type Response } from 'k6/http';
import { SharedArray } from 'k6/data';
import type { Options } from 'k6/options';
import type { ErrorBody, SendMessageRequest } from '../../web/src/api-schema.d.ts';
import { partDReads } from '../move/read-lanes-k6.ts';
import { plan } from '../move/plan.ts';
import { workloadOptions } from '../move/workload-options.ts';
import { uuid } from '../seed.ts';
import { rates, seconds, topicNames, type Cell } from './plan.ts';
import type { TopicFixture } from './fixture.ts';

const data = JSON.parse(open('/fixture/data.json')) as TopicFixture;
const tokens = new SharedArray<string>('members', () => JSON.parse(open('/fixture/tokens.json')));
const cell = JSON.parse(__ENV.TOPIC_CELL) as Cell;
const shape = plan(false);
const { scenarios } = workloadOptions({ ...shape, seconds: 360, drain: seconds.drain, sendRate: rates[cell.rate] },
  { part: 'D', size: 100, round: 1, arm: 'baseline' }).options;
if (cell.rate === 'S2') Object.assign(scenarios!.send, { preAllocatedVUs: 300 });
const base = __ENV.BASE_URL;
const reads = partDReads(base, data, shape.topicLimit, true);
const bridge = execution as unknown as { topicSendGate(): string; topicSendIndex(): number };
export const options: Options = { scenarios: {
  ...scenarios, coordinator: { executor: 'constant-vus', vus: 1, duration: '360s', exec: 'coordinator' },
}, discardResponseBodies: true, systemTags: ['scenario', 'status', 'name', 'error_code'] };

function state() {
  return bridge.topicSendGate().trim().split(' ').map(Number);
}

export function coordinator() {
  if (execution.scenario.iterationInTest === 0) console.log('TOPIC_READY');
  const [, , , stop] = state();
  if (stop) {
    console.log('TOPIC_COMPLETE');
    execution.test.abort('TOPIC_SEND_COMPLETE');
  }
  sleep(0.05);
}

function log(kind: 'BEGIN', row: [string, number, number]): void;
function log(kind: 'END', row: [string, number, number, number, string, number, boolean]): void;
function log(kind: string, row: unknown) {
  console.log(`TOPIC_${kind} ${JSON.stringify(row)}`);
}

function track(lane: string, call: (index: number) => { response: Response; error: string }) {
  const [sendStart, sendEnd, readEnd] = state();
  const start = Date.now();
  if (lane === 'send' ? !sendStart || start < sendStart || start >= sendEnd : !readEnd || start >= readEnd) {
    if (lane.startsWith('topic')) sleep(0.02);
    return;
  }
  const index = execution.scenario.iterationInTest;
  log('BEGIN', [lane, index, start]);
  const { response, error } = call(index);
  log('END', [lane, index, Date.now(), response.status, error, response.timings.duration, response.error_code === 1050]);
}

function responseError(response: Response) {
  if (response.status >= 200 && response.status < 300) return '';
  try { return (response.json() as ErrorBody)?.error ?? ''; } catch { return ''; }
}

export function send() {
  track('send', () => {
    const index = bridge.topicSendIndex();
    const member = index % tokens.length;
    const id = uuid();
    const input: SendMessageRequest = { client_message_id: id, body: 'Load test message' };
    if (cell.arm === 'TE') input.topic_name = topicNames[index % topicNames.length];
    if (cell.arm === 'TN') input.topic_name = `t1007-new-${id}`;
    if (cell.arm === 'R') input.reply_to = data.roots[index % data.roots.length];
    const response = http.post(`${base}/api/v1/orgs/${data.organization}/channels/${data.chain.channel}/messages`, JSON.stringify(input), {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[member]}`,
        'X-Load-Client-IP': `10.0.${(member >>> 8) & 255}.${member & 255}` },
      timeout: `${seconds.timeout}s`, redirects: 0, responseType: 'text', tags: { name: 'send' },
    });
    return { response, error: responseError(response) };
  });
}

function read(name: keyof typeof reads) {
  track(execution.scenario.name, () => {
    const { response, outcome } = reads[name]();
    return { response, error: responseError(response) || (outcome === 'otherErrors' ? 'unexpected read response' : '') };
  });
}

export const channels = () => read('channels');
export const topics = () => read('topics');
export const reader = () => read('reader');

export function handleSummary(summary: unknown) {
  return { stdout: 'TOPIC_SUMMARY ' + JSON.stringify(summary) + '\n' };
}

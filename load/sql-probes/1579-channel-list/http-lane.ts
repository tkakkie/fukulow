import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runMoveClient } from '../../move/placement.ts';
import type { Stack } from '../../slice5/stack.ts';
import type { VerifyPlacement } from '../../slice5/ubuntu-placement.ts';
import type { Artifacts } from '../519-unread-counts/counts-explain-bench.ts';
import { sampleHttp, summarizeHttp, type sampleRequests, type HttpWindow, type Reader } from './http-samples.ts';
import type { HttpMember } from './members.ts';
import { clients, type Workload } from './options.ts';
import type { Measure } from './host.ts';

export async function httpLane(stack: Stack, source: string, scratch: string, list: Omit<Reader, 'token'>, members: HttpMember[], plan: Workload,
  nodeImage: string | undefined, artifacts: Artifacts, signal: AbortSignal, measure: Measure, verify?: VerifyPlacement) {
  return measureHttp(stack, source, scratch, list, members, plan, nodeImage, artifacts, signal, measure, verify,
    '1579-channel-list/http-samples.ts', sampleHttp);
}

export async function measureHttp<Input extends { url: string }, Body>(stack: Stack, source: string, scratch: string,
  list: Input, members: HttpMember[], plan: Workload, nodeImage: string | undefined, artifacts: Artifacts,
  signal: AbortSignal, measure: Measure, verify: VerifyPlacement | undefined, sampler: string,
  sample: (list: Input, selected: HttpMember[], window: Omit<HttpWindow, 'completedInWindow'>, signal?: AbortSignal) =>
    ReturnType<typeof sampleRequests<Body>>, bodyStatus?: (status: number | null) => boolean) {
  const run = async (label: string, window: Omit<HttpWindow, 'completedInWindow'>) => {
    console.log('HTTP ' + label);
    const selected = members.slice(0, window.clients);
    const raw = await measure('http-' + label, async () => {
      if (!verify || !nodeImage) return sample(list, selected, window, signal);
      const input = join(scratch, 'http-input.json'), output = join(scratch, 'http-output.json');
      const url = new URL(new URL(list.url).pathname, 'http://app:8080').href;
      writeFileSync(input, JSON.stringify({ list: { ...list, url }, members: selected, window }), { mode: 0o600, flag: 'wx' });
      try {
        await runMoveClient({ name: stack.env.LOAD_PROJECT + '-http-' + label, dir: scratch, verify, image: nodeImage,
          options: ['--label', 'com.docker.compose.project=' + stack.env.LOAD_PROJECT, '--network', stack.network,
            '--user', process.getuid!() + ':' + process.getgid!(), '--cap-drop', 'ALL',
            '-v', scratch + ':/probe', '-v', source + '/load:/src/load:ro'],
          argv: ['node', '/src/load/sql-probes/' + sampler, '/probe/http-input.json', '/probe/http-output.json'],
          timeoutMs: window.duration ? (window.duration + 30) * 1000 : 300_000 }, signal);
        return JSON.parse(readFileSync(output, 'utf8')) as Awaited<ReturnType<typeof sampleRequests<Body>>>;
      } finally {
        rmSync(input, { force: true });
        rmSync(output, { force: true });
      }
    });
    artifacts.text('http-' + label + '.json', JSON.stringify(raw) + '\n');
    return summarizeHttp(raw, window, bodyStatus);
  };
  const serial = await run('serial', { clients: 1, duration: 0, warmups: plan.httpWarmups, serial: plan.httpSerial });
  const levels = [];
  for (const level of clients) levels.push(await run(String(level), { clients: level, duration: plan.seconds, warmups: 0, serial: 0 }));
  return { serial, levels };
}

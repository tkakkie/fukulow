import { readFileSync, writeFileSync } from 'node:fs';
import { is2xx, sampleRequests, summarizeHttp, type HttpWindow } from '../1579-channel-list/http-samples.ts';
import type { HttpMember } from '../1579-channel-list/members.ts';
import { checkLayout } from './body.ts';
import type { Variant } from './fixture.ts';

export type ReaderInput = { url: string; channels: string[]; variant: Variant };

const is200 = (status: number | null) => status === 200;
const layoutStatus = (variant: Variant) => variant === 'W1' ? is200 : is2xx;

export function summarizeSections(raw: Awaited<ReturnType<typeof sampleSections>>, window: Pick<HttpWindow, 'clients' | 'duration'>,
  variant: Variant) {
  return summarizeHttp(raw, window, layoutStatus(variant), variant === 'W1' && window.duration > 0 ? is200 : is2xx);
}

export function sampleSections(list: ReaderInput, members: HttpMember[], window: Omit<HttpWindow, 'completedInWindow'>, signal?: AbortSignal) {
  return sampleRequests(list.url, members, window, body => checkLayout(body, list.channels, list.variant), signal, layoutStatus(list.variant));
}

if (import.meta.main) {
  const [input, output] = process.argv.slice(2);
  const { list, members, window } = JSON.parse(readFileSync(input, 'utf8'));
  const raw = await sampleSections(list, members, window);
  writeFileSync(output, JSON.stringify(raw) + '\n', { mode: 0o600, flag: 'wx' });
}

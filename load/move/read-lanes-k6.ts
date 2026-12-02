import http, { type Response } from 'k6/http';
import type { ChannelList, TopicPage } from '../../web/src/api-schema.d.ts';
import { httpOutcome, params } from '../seed.ts';
import type { Outcome } from './metrics.ts';
import type { Fixture } from './fixture.ts';

function json<T>(response: Response): T | undefined {
  try { return response.json() as T; } catch { return undefined; }
}

export function partDReads(base: string, data: Fixture, topicLimit: number, keepReaderBody = false) {
  const org = `${base}/api/v1/orgs/${data.organization}`;
  const channel = `${org}/channels/${data.chain.channel}`;
  return {
    reader(headers?: Record<string, string>): { response: Response; outcome: Outcome } {
      const response = http.get(`${base}/api/v1/orgs/${data.otherOrganization}/channels`,
        { ...params('other_organization', data.reader, headers), ...(keepReaderBody && { responseType: 'text' }) });
      return { response, outcome: httpOutcome(response, 200) };
    },
    channels(headers?: Record<string, string>): { response: Response; outcome: Outcome } {
      const response = http.get(`${org}/channels`, { ...params('channel_list', data.reader, headers), responseType: 'text' });
      const full = response.status === 200 && json<ChannelList>(response)?.channels?.length === data.channels.length;
      return { response, outcome: response.status === 200 && !full ? 'otherErrors' : httpOutcome(response, 200) };
    },
    topics(headers?: Record<string, string>): { response: Response; outcome: Outcome } {
      const response = http.get(`${channel}/topics?limit=${topicLimit}`, { ...params('topic_list', data.reader, headers), responseType: 'text' });
      const full = response.status === 200 && json<TopicPage>(response)?.topics?.length === topicLimit;
      return { response, outcome: response.status === 200 && !full ? 'otherErrors' : httpOutcome(response, 200) };
    },
  };
}

import type { components } from '../../web/src/api-schema.d.ts';
import { channel, endpoints, org, requestPath, type Arm, type Endpoint, type Route } from './plan.ts';

export type ReadName = 'account' | Endpoint;
export type Read = { name: ReadName; path: string; offset: number };
export type FrozenRead = Read & { headers: Record<string, string> };
export const routePath = (route: Route) => route === 'root' ? '/' : `/o/${org}/c/${channel}`;
export const initialReads = (arm: Arm, route: Route): Read[] => [
  { name: 'account', path: '/api/v1/me', offset: 0 },
  ...endpoints(arm).map(name => ({ name, path: requestPath(route, name), offset: 0 })),
];

// Also serialized into the script document. Return booleans only.
export function validReadShape(value: unknown, name: ReadName, expectedOrg: string, expectedChannel: string) {
  if (!value || typeof value !== 'object') return false;
  if (name === 'account') {
    const body = value as Partial<components['schemas']['AccountIdentity']>;
    return typeof body.account?.id === 'string' && body.account.email === 'm2@a.invalid' &&
      Array.isArray(body.organizations) && body.organizations.some(org => org?.organization_id === expectedOrg);
  }
  if (name === 'me') {
    const body = value as Partial<components['schemas']['Identity']>;
    return body.organization?.organization_id === expectedOrg && typeof body.member?.id === 'string';
  }
  const startup = value as Partial<components['schemas']['StartupResponse']>;
  if (name !== 'T' && startup.channel_list?.channels?.length !== 50) return false;
  if (name === 'L') return startup.timeline === null;
  const timeline = name === 'T' ? (value as Partial<components['schemas']['InitialTimelineResponse']>).timeline : startup.timeline;
  return timeline?.channel_id === expectedChannel && !!timeline.page && !!timeline.authors;
}

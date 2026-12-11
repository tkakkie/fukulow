import type { Identity, NativeSessionResponse, SignInRequest } from '../../../web/src/api-schema.d.ts';
import { clients } from './options.ts';

export type HttpMember = { memberId: string; token: string };

// Fresh stacks use the same IDs for the hot reader and the first 15 seeded Load Members.
export function selectMembers(count: typeof clients[number]) {
  return Array.from({ length: count }, (_, index) => ({
    memberId: '15790000-0000-4000-8000-' + (index + 1).toString(16).padStart(12, '0'),
    email: index === 0 ? 'reader@example.invalid' : `member-${index - 1}@example.invalid`,
  }));
}

export async function signInMembers(base: string, organization: string, selected: ReturnType<typeof selectMembers>,
  password: string, readerToken: string): Promise<HttpMember[]> {
  const members: HttpMember[] = [];
  for (const { memberId, email } of selected) {
    let token = readerToken;
    if (members.length) {
      const body: SignInRequest = { email, password };
      const response = await fetch(base + '/api/v1/native/session', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      if (response.status !== 200) throw new Error(`HTTP Member ${memberId} sign-in returned ${response.status}`);
      ({ token } = await response.json() as NativeSessionResponse);
    }
    const response = await fetch(base + `/api/v1/orgs/${organization}/me`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) throw new Error(`HTTP Member ${memberId} identity returned ${response.status}`);
    const identity = await response.json() as Identity;
    if (identity.organization.organization_id !== organization || identity.member.id !== memberId || identity.member.role !== 'member')
      throw new Error(`HTTP Member ${memberId} is not the selected active Member`);
    members.push({ memberId, token });
  }
  return members;
}

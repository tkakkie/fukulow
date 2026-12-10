import { createHash, randomBytes } from 'node:crypto';
import { burstChannelIndex, openChannelIndex, seed, slots, writers, type Block } from './plan.ts';
import type { Stack } from './stack.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const sqlUuid = (value: string) => {
  if (!uuid.test(value)) throw new Error('Invalid fixture UUID');
  return `'${value}'::uuid`;
};
function id(name: string) {
  const hex = createHash('sha256').update(`${seed}/${name}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const email = (index: number) => `member-${index}@example.invalid`;
const owner = 'owner@example.invalid';

async function post(origin: string, path: string, data: object, statuses: number[], token?: string) {
  const response = await fetch(origin + path, { method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(data), signal: AbortSignal.timeout(15_000) });
  if (!statuses.includes(response.status)) throw new Error(`Fixture POST ${path} returned ${response.status}`);
  return response.json();
}

export async function fixture(stack: Stack, direct: string, block: Block) {
  const password = randomBytes(24).toString('hex');
  await post(direct, '/api/v1/setup', { email: owner, password, name: 'Fixture Owner',
    organization_name: 'Notification load', setup_token: stack.setupToken }, [201]);
  const org = stack.sql('SELECT organization_id FROM organizations;');
  const scope = sqlUuid(org);
  const generation = stack.sql(`SELECT history_generation FROM organizations WHERE organization_id=${scope};`);
  sqlUuid(generation);
  const members = Array.from({ length: writers + block.pages }, (_, i) => ({
    member: id(`member/${i}`), email: email(i), token: randomBytes(32).toString('hex'),
  }));
  const pages = members.slice(writers);
  const publicCount = block.channels - Number(block.cell === 'steady');
  const channels = Array.from({ length: publicCount }, (_, i) => id(`channel/${i}`));
  const burstChannel = block.cell === 'burst' ? channels[burstChannelIndex] : undefined;
  const rows = members.map(({ member, email, token }, i) =>
    `(${sqlUuid(member)},'${email}','Fixture Member ${i}',decode('${createHash('sha256').update(token).digest('hex')}','hex'))`);
  stack.sql(`BEGIN;
    CREATE TEMP TABLE notify_members AS SELECT * FROM (VALUES ${rows.join(',')}) AS t(id,email,name,token_hash);
    INSERT INTO accounts(id,email,password_hash)
      SELECT m.id,m.email,a.password_hash FROM notify_members m CROSS JOIN accounts a WHERE a.email='${owner}';
    INSERT INTO users(organization_id,id,account_id,name,role)
      SELECT ${scope},id,id,name,'member' FROM notify_members;
    INSERT INTO account_sessions(account_id,token_hash) SELECT id,token_hash FROM notify_members;
    INSERT INTO channels(organization_id,id,name,visibility) VALUES ${channels.map((channel, i) =>
      `(${scope},${sqlUuid(channel)},'fixture-${String(i).padStart(2, '0')}','public')`).join(',')};
    ${burstChannel ? `INSERT INTO channel_members(organization_id,channel_id,member_id,membership_revision)
      SELECT u.organization_id,${sqlUuid(burstChannel)},u.id,u.membership_revision
      FROM users u JOIN notify_members m ON m.id=u.id WHERE u.organization_id=${scope};` : ''}
    COMMIT;`);
  if (block.cell === 'steady') {
    for (const [index, page] of pages.entries()) {
      const dm = await post(direct, `/api/v1/orgs/${org}/dms`, { member_id: page.member }, [200, 201], members[index].token);
      sqlUuid(dm.id);
      channels.push(dm.id);
    }
  }
  const lanes = members.map(({ member, token }) => ({ identity: { member, token },
    slots: [] as { index: number; at_ms: number; end_ms: number; client: string; channel: string; body: string }[] }));
  const schedule = slots(block).map((slot, index) => {
    const writer = members[slot.writer];
    const client = id(`send/${block.cell}/${index}`);
    const channel = channels[slot.channel];
    const targets = slot.kind !== 'mention' ? [] : slot.target === undefined ? pages : [pages[slot.target]];
    const mentions = targets.map(page => page.member).sort();
    const body = `#413 ${slot.kind} ${index} ${mentions.map(member => `@{member:${member}}`).join(' ')}`;
    lanes[slot.writer].slots.push({ index, at_ms: slot.atMs, end_ms: Math.floor(slot.atMs / 1000) * 1000 + 1000, client, channel, body });
    return { ...slot, client, channelId: channel, sender: writer.member, mentions };
  });
  const pageFixtures = pages.map(({ member, email }, index) => ({ member, email, password,
    channels: [...channels.slice(0, publicCount), ...(block.cell === 'steady' ? [channels[publicCount + index]] : [])] }));
  return { org, open: channels[openChannelIndex], burstChannel, channels, pages: pageFixtures, schedule,
    bot: { organization: org, generation, lanes: lanes.filter(lane => lane.slots.length) } };
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;

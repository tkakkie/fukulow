import { randomBytes } from 'node:crypto';
import type { Stack } from '../slice5/stack.ts';
import { config, type Arm } from './config.ts';
import { reclaimOrganizations } from './reclaim-fixture.ts';
import { replayCreateLogSQL } from './replay-fixture.ts';

export function seedWriteTraffic(stack: Pick<Stack, 'sql'>, arm: Arm) {
  const { durationSeconds, organizations } = config.reclaim;
  return organizations.filter(org => org.active).map(org => {
    const organization = reclaimOrganizations[org.id];
    const members = Array.from({ length: Math.max(org.sendsPerSecond, org.receiptsPerSecond) + 1 },
      (_, n) => ({ name: `pr3-${org.id}-${n}`, token: randomBytes(32).toString('hex') }));
    const channel = stack.sql(`SELECT id FROM channels WHERE organization_id='${organization}';`);
    const generation = stack.sql(`SELECT history_generation FROM organizations WHERE organization_id='${organization}';`);
    const targets = durationSeconds + 1;
    const rows = JSON.parse(stack.sql(`\\set QUIET on
      BEGIN;
      CREATE TEMP TABLE workload_members ON COMMIT DROP AS
        SELECT gen_random_uuid() AS id, name, token FROM (VALUES
          ${members.map(member => `('${member.name}','${member.token}')`).join(',')}
        ) AS m(name,token);
      INSERT INTO accounts (id,email,password_hash)
        SELECT id,name || '@example.invalid','probe-only' FROM workload_members;
      INSERT INTO users (organization_id,id,account_id,name,role)
        SELECT '${organization}',id,id,name,'member' FROM workload_members;
      INSERT INTO account_sessions (account_id,token_hash)
        SELECT id,sha256(convert_to(token,'UTF8')) FROM workload_members;
      INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body)
        SELECT '${organization}',gen_random_uuid(),'${channel}',n,u.id,gen_random_uuid(),'Reaction target'
        FROM users u CROSS JOIN generate_series(1,${targets}) n
        WHERE u.organization_id='${organization}' AND u.name='${members.at(-1)!.name}';
      INSERT INTO channel_message_sequences (organization_id,channel_id,seq)
        VALUES ('${organization}','${channel}',${targets});
      ${replayCreateLogSQL(arm, organization, [channel])}
      SELECT json_build_object(
        'ids',(SELECT json_object_agg(name,id) FROM workload_members),
        'targets',(SELECT json_agg(id ORDER BY seq) FROM messages WHERE organization_id='${organization}' AND channel_id='${channel}'));
      COMMIT;`)) as { ids: Record<string, string>; targets: string[] };
    const actors = members.map(({ name, token }) => ({ id: rows.ids[name], token }));
    const peer = actors.pop()!;
    return { ...org, organization, channel, generation, tail: targets, targets: rows.targets, actors, peer };
  });
}

export type WriteOrganization = ReturnType<typeof seedWriteTraffic>[number];

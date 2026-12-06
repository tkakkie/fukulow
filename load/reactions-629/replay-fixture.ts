import { createHash } from 'node:crypto';
import { createLog } from '../channel-log.ts';
import { seed, sleep, type Stack } from '../slice5/stack.ts';
import { checksumSQL, prefillSQL, settleSQL } from '../slice5/fixture.ts';
import { config, type Arm, type Cell } from './config.ts';
import { overlaySQL } from './overlay-fixture.ts';

const { fixture } = config.replay;
export const checksum = (value: string) => createHash('sha256').update(value).digest('hex');

// B′ predates #620 and still reads Create positions from the legacy log.
export function replayCreateLogSQL(arm: Arm, organization: string, channels: string[]) {
  const assertShape = `DO $$ BEGIN
    IF to_regclass('public.channel_log') IS NULL OR EXISTS (
      SELECT FROM pg_attribute WHERE attrelid=to_regclass('public.channel_log')
        AND attname='client_message_id' AND NOT attisdropped
    ) <> ${arm === 'B'} THEN RAISE EXCEPTION 'channel_log shape does not match replay arm ${arm}'; END IF;
  END $$;`;
  return arm === 'B' ? assertShape + '\n' + createLog(organization, channels) : assertShape;
}

export async function materializeReplay(stack: Stack, arm: Arm, cell: Cell, reactors: number) {
  const seeded = await seed(stack);
  const { organization, channels } = seeded;
  const cases = fixture.replayChannels.map(({ name, messages }, index) =>
    ({ name, id: channels[index], base: messages, tail: messages + config.replay.cells[cell].overlayPositions }));
  stack.sql(prefillSQL(organization, cases.map(channel => channel.id), cases.map(channel => channel.base)));
  stack.sql(replayCreateLogSQL(arm, organization, cases.map(channel => channel.id)));
  const fingerprint = stack.sql(checksumSQL);
  if (!/^[a-f0-9]{32}$/.test(fingerprint)) throw new Error('Missing #515 fixture checksum');
  const base = checksum(fingerprint);
  const hashes: { base: string; expansion?: string; overlay?: string } = { base };
  if (cell !== 'a') {
    const seedValue = fixture.expansion.seed;
    stack.sql(`BEGIN;
      INSERT INTO accounts (id,email,password_hash)
      SELECT md5('${seedValue}/account/' || n)::uuid, 'expanded-' || n || '@example.invalid', a.password_hash
      FROM accounts a CROSS JOIN generate_series(1, ${fixture.expansion.members} -
        (SELECT count(*) FROM users WHERE organization_id='${organization}')) n
      WHERE a.email='seed@example.invalid';
      INSERT INTO users (organization_id,id,account_id,name,role)
      SELECT '${organization}', md5('${seedValue}/member/' || a.email)::uuid, a.id, 'Load Member','member'
      FROM accounts a WHERE a.email LIKE 'expanded-%' ORDER BY a.email;
      COMMIT;`);
    const expansion = stack.sql(`SELECT count(*) || '|' || string_agg(concat_ws('/', a.email, u.id, u.role), ',' ORDER BY a.email)
      FROM users u JOIN accounts a ON a.id=u.account_id WHERE u.organization_id='${organization}' AND a.email LIKE 'expanded-%';`);
    const total = Number(stack.sql(`SELECT count(*) FROM users WHERE organization_id='${organization}' AND deactivated_at IS NULL;`));
    if (total !== fixture.expansion.members || !expansion.includes('|expanded-')) throw new Error('D4 expansion mismatch');
    hashes.expansion = checksum(expansion);
    hashes.overlay = checksum(cases.map(channel => stack.sql(overlaySQL(arm, cell, reactors, organization, channel))).join('\n'));
  }
  stack.sql(settleSQL);
  await sleep(5000);
  const generation = stack.sql(`SELECT history_generation FROM organizations WHERE organization_id='${organization}';`);
  const subscribers = stack.sql(`SELECT u.id, u.membership_revision FROM users u JOIN accounts a ON a.id=u.account_id
    WHERE u.organization_id='${organization}' AND a.email LIKE 'member-%' ORDER BY a.email LIMIT ${config.replay.sharedRefillSubscribers};`)
    .split('\n').map(row => row.split('|'));
  return { organization, tokens: seeded.tokens, cases, hashes, generation, subscribers };
}

export type ReplayFixture = Awaited<ReturnType<typeof materializeReplay>>;

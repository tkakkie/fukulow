import { org } from './sql.ts';

export const multiWriter = 'unread-multi-writer';
const senderPrefix = 'unread-multi-sender-';
export const multiSender = (index: number) => senderPrefix + index;
const controlIds = (channels: number) => `SELECT md5('channel-'||g)::uuid AS id, g FROM generate_series(2,${channels}) g`;

export const seedControls = (channels: number) => `
INSERT INTO channels (organization_id,id,name,visibility)
SELECT ${org},id,'channel-'||g,'private' FROM (${controlIds(channels)}) controls;
INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body,created_at)
SELECT ${org},md5('control-'||g)::uuid,id,1,md5('member-0')::uuid,md5('control-'||g)::uuid,'control',timestamptz '2026-11-01'
FROM (${controlIds(channels)}) controls;
INSERT INTO channel_message_sequences (organization_id,channel_id,seq)
SELECT ${org},id,1 FROM (${controlIds(channels)}) controls;
INSERT INTO channel_members (organization_id,channel_id,member_id,membership_revision)
SELECT ${org},id,md5('member-0')::uuid,0 FROM (${controlIds(channels)}) controls;`;

export const probeChannelsSql = `SELECT json_agg(json_build_object('id',id,'fixtureIndex',split_part(name,'-',2)::int) ORDER BY id)
FROM channels WHERE organization_id=${org};`;

export const probeLocksSql = (channels: number) => `
WITH keys AS (
  SELECT g, hashtextextended(${org}::text||'/'||md5('channel-'||g)::uuid::text,135) AS key
  FROM generate_series(1,${channels}) g
)
SELECT COALESCE(json_agg(json_build_object('fixtureIndex',k.g,'application',a.application_name,'granted',l.granted)), '[]')
FROM pg_locks l
JOIN pg_stat_activity a USING (pid)
JOIN keys k ON l.classid::bigint = ((k.key >> 32) & 4294967295)
  AND l.objid::bigint = (k.key & 4294967295)
WHERE a.datname=current_database() AND l.database=a.datid AND l.locktype='advisory' AND l.objsubid=1
  AND ((a.application_name='${multiWriter}' AND l.mode='ShareLock')
    OR (a.application_name='${senderPrefix}'||k.g AND l.mode='ExclusiveLock'));`;

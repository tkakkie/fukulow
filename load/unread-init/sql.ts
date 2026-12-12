import { readFileSync } from 'node:fs';
import type { Point } from './model.ts';
export const org="md5('org')::uuid",member="md5('member-1')::uuid",channel="md5('channel-1')::uuid";
export const scopedBegin = `BEGIN; DO $$ BEGIN PERFORM set_config('fukulow.organization_id',${org}::text,true); END $$; `;
export const defaultStatementTimeoutSeconds = 850;
export const defaultLockTimeoutSeconds = 840;
export const beginWithTimeout = (statementTimeout: '850s' | null = `${defaultStatementTimeoutSeconds}s`) =>
  scopedBegin + (statementTimeout ? `SET LOCAL statement_timeout='${statementTimeout}'; ` : '') + `SET LOCAL lock_timeout='${defaultLockTimeoutSeconds}s';`;
export const begin = beginWithTimeout();
export const barrier=(shared:boolean,channelId=channel)=>`SELECT pg_advisory_xact_lock${shared?'_shared':''}(hashtextextended(${org}::text||'/'||${channelId}::text,135));`;
export function fixture(point:Point,publicChannels:number) {
  const channels=['join','reactivate'].includes(point.operation)?publicChannels:1;
  let sql=readFileSync(new URL('seed.sql',import.meta.url),'utf8').replaceAll('@members@',String(point.members)).replaceAll('@topics@',String(point.topics)).replaceAll('@channels@',String(channels)).replaceAll('@guest@',String(point.operation==='guest-grant'));
  if(['join','reactivate','guest-grant'].includes(point.operation)) {
    if(point.operation==='reactivate')sql+=`UPDATE users SET deactivated_at=clock_timestamp() WHERE organization_id=${org} AND id=${member};`;
    if(point.operation==='join') {
      // Keep the account, but no Member identity exists until the measured INSERT.
      // The never-activated fixture Member is suppressed during seed instead below.
      sql=sql.replace('FROM generate_series(0,1) g;', 'FROM generate_series(0,0) g;');
    }
    sql+=`UPDATE channels SET visibility='public' WHERE organization_id=${org};`;
  }
  if(point.operation==='regrant')sql+=grant()+`;
INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body,created_at) VALUES
(${org},md5('between-grants')::uuid,${channel},${point.topics+1},md5('member-0')::uuid,md5('between-grants')::uuid,'between grants',timestamptz '2026-11-01');
UPDATE channel_message_sequences SET seq=seq+1 WHERE organization_id=${org} AND channel_id=${channel};`;
  return sql+'\nANALYZE;';
}
const grant=()=>`INSERT INTO channel_members (organization_id,channel_id,member_id,membership_revision) SELECT ${org},${channel},id,membership_revision FROM users WHERE organization_id=${org} AND id=${member}`;
export function mutation(p:Point):string {
  switch(p.operation){
    case 'private-grant':case 'guest-grant':return grant();
    case 'public':return `UPDATE channels SET visibility='public' WHERE organization_id=${org} AND id=${channel}`;
    case 'reactivate':return `UPDATE users SET deactivated_at=NULL WHERE organization_id=${org} AND id=${member}`;
    case 'join':return `INSERT INTO users (organization_id,id,name,role,account_id) VALUES (${org},${member},'Member 1','member',md5('account-1')::uuid)`;
    case 'regrant':return grant();
  }
}
export const revoke=`DELETE FROM channel_members WHERE organization_id=${org} AND channel_id=${channel} AND member_id=${member};`;
export const accessMutation = (p: Point) => p.operation === 'regrant' ? `${revoke}\n${mutation(p)}` : mutation(p);
export const senderStatement=(channelId=channel,messageId='sender-probe')=>`${barrier(false,channelId)}
WITH next AS (UPDATE channel_message_sequences SET seq=seq+1 WHERE organization_id=${org} AND channel_id=${channelId} RETURNING seq)
INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body,created_at)
SELECT ${org},md5('${messageId}')::uuid,${channelId},seq,md5('member-0')::uuid,md5('${messageId}')::uuid,'probe',timestamptz '2026-11-01' FROM next;`;
export const sender=senderStatement();
export const baselineRows=`SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY channel_id,member_id),'[]') FROM channel_read_positions p WHERE organization_id=${org};`;
export const stats=`SELECT jsonb_object_agg(relname,jsonb_build_object('insert',n_tup_ins,'update',n_tup_upd,'delete',n_tup_del)) FROM pg_stat_user_tables WHERE relname IN ('channel_read_positions','topic_read_positions');`;
const serverSource = (file: string) => readFileSync(new URL(`../../server/src/${file}`, import.meta.url), 'utf8');
export const countSource = 'messages/unread/counts.rs';
// Use current production count SQL verbatim: this also measures Mention counts.
export function countSql(source = serverSource){const sql=/const LIST_COUNTS_SQL: &str = r#"([\s\S]*?)"#;/.exec(source(countSource))?.[1];if(!sql)throw new Error('counts source drift');return sql;}

const projectionFile = 'messages/topics/projection.rs';
const mentionsFile = 'messages/mentions.rs';

function mentionPageSource(source: typeof serverSource) {
  const template = /^pub\(super\) fn page_sql\(page: &str, order: &str\) -> String \{\s*format!\(\s*"((?:[^"\\]|\\[\s\S])*)",\s*crate::auth::([a-z_]\w*)::GENERATION_SQL,\s*crate::auth::([a-z_]\w*)::RETAINED_IDENTITIES_SQL\s*\)\s*\}/m.exec(source(mentionsFile));
  if (!template) {
    throw new Error(`${mentionsFile} source drift: expected mentions::page_sql format and arguments`);
  }
  const [, format, history, members] = template;
  return { format, historyFile: `auth/${history}.rs`, membersFile: `auth/${members}.rs` };
}

export function projectionSources(source = serverSource) {
  const { membersFile, historyFile } = mentionPageSource(source);
  return [projectionFile, mentionsFile, membersFile, historyFile] as const;
}

function interpolateSql(template: string, source: string, substitutions: [string, string[]][]): string {
  for (const [placeholder, values] of substitutions) {
    const parts = template.split(placeholder);
    if (parts.length !== values.length + 1) {
      throw new Error(`${source} source drift: expected ${values.length} occurrence(s) of ${placeholder}, found ${parts.length - 1}`);
    }
    template = values.reduce((sql, value, index) => sql + value + parts[index + 1], parts[0]);
  }
  const unexpanded = template.match(/\{[^{}\n]*\}/);
  if (unexpanded) throw new Error(`${source} source drift: unexpanded placeholder ${unexpanded[0]}`);
  return template;
}

function wrapMentionPage(page: string, order: string, source: typeof serverSource): string {
  const { format, membersFile, historyFile } = mentionPageSource(source);
  const identities = /const RETAINED_IDENTITIES_SQL: &str =\s*"([^"\\]+)";/.exec(source(membersFile))?.[1];
  if (!identities) throw new Error(`${membersFile} source drift: expected RETAINED_IDENTITIES_SQL literal`);
  const generation = /const GENERATION_SQL: &str =\s*"([^"\\]+)";/.exec(source(historyFile))?.[1];
  if (!generation) throw new Error(`${historyFile} source drift: expected GENERATION_SQL literal`);
  // Rust removes the newline and leading whitespace after each continuation.
  const sql = JSON.parse('"' + format.replace(/\\\r?\n\s*/g, '') + '"') as string;
  return interpolateSql(sql, mentionsFile, [
    ['{}', [generation, identities]],
    ['{page}', [page]],
    ['{order}', [order]],
  ]);
}

export function projectionSql(readSource = serverSource, newer = false, visibilitySql?: string): string {
  const file = projectionFile;
  const source = readSource(file);
  const projection = /^pub\(in crate::messages\) fn page_sql\(\) -> String \{\s*page_sql_in_direction\(false\)\s*\}\s*pub\(in crate::messages\) fn page_sql_in_direction\(newer: bool\) -> String \{\n([\s\S]*?)\n\}/m.exec(source)?.[1];
  const format = /^([\s\S]*?)    let sql = format!\(\s*r#"([\s\S]*?)"#,([\s\S]*)$/.exec(projection ?? '');
  if (!format) throw new Error(`${file} source drift: expected older-page SQL builder and template`);
  const [, direction, template, argumentsAndWrap] = format;
  if (direction.trim() !== `let order = if newer { "ASC" } else { "DESC" };
    let range = |position: &str, bigint: &str| {
        if newer {
            format!("{position} > $6{bigint} AND {position} <= $5{bigint}")
        } else {
            format!("{position} <= LEAST($5{bigint}, $6{bigint} - 1)")
        }
    };`) {
    throw new Error(`${file} source drift: expected newer-dependent order and range closure`);
  }
  if (argumentsAndWrap.trim() !== `channels::member_visibility_sql(false),
        unchanged_range = range("t.last_seq", "::bigint"),
        main_range = range("m.seq", ""),
        positioned_range = range("last_seq", ""),
    );
    mentions::page_sql(&sql, &format!("p.last_seq {order}"))`) {
    throw new Error(`${file} source drift: expected projection format arguments and mentions::page_sql call`);
  }

  const order = newer ? 'ASC' : 'DESC';
  const range = (position: string, bigint = '') => newer
    ? `${position} > $6${bigint} AND ${position} <= $5${bigint}`
    : `${position} <= LEAST($5${bigint}, $6${bigint} - 1)`;
  // Historical D paired reads used this equivalent predicate on ordinary Channels.
  const visibility = visibilitySql ?? `SELECT EXISTS (SELECT 1 FROM channels c JOIN users u ON u.organization_id=c.organization_id
    WHERE c.organization_id=$1 AND c.id=$4 AND u.id=$2 AND u.membership_revision=$3 AND u.deactivated_at IS NULL
    AND ((c.visibility='public' AND u.role<>'guest') OR EXISTS(SELECT 1 FROM channel_members cm WHERE cm.organization_id=$1 AND cm.channel_id=$4 AND cm.member_id=$2 AND cm.membership_revision=$3)))`;
  const page = interpolateSql(template, file, [
    ['{}', [visibility]],
    ['{unchanged_range}', [range('t.last_seq', '::bigint')]],
    ['{main_range}', [range('m.seq')]],
    ['{positioned_range}', [range('last_seq')]],
    ['{order}', [order, order, order, order]],
  ]);
  return wrapMentionPage(page, `p.last_seq ${order}`, readSource);
}
function inheritTopicOrdinals(sql: string, topic: string, position: string, anchor: string) {
  const fallback = ') END, 0) AS read_other_ordinal';
  if (sql.split(fallback).length !== 2 || sql.split(anchor).length !== 2) throw new Error('Topic ordinal SQL source drift');
  return sql.replace(fallback, ') END, g.ordinal - g.own_ordinal, 0) AS read_other_ordinal')
    .replace(anchor, `    LEFT JOIN LATERAL (
        SELECT o.* FROM message_count_ordinals($1, ${position}.channel_id, ${topic}, $2, ${position}.initial_seq) o
        WHERE ${topic} IS NOT NULL AND tr.read_seq IS NULL AND ${position}.initial_seq IS NOT NULL
            AND ${position}.snapshot_id IS NULL
        OFFSET 0
    ) g ON true
${anchor}`);
}

export function readQueries(lazy: boolean) {
  const counts = countSql(), projection = projectionSql();
  if (!lazy) return { counts, projection };
  return {
    counts: inheritTopicOrdinals(counts, 't.id', 'p', '        WHERE t.organization_id = $1 AND t.channel_id = c.channel_id'),
    projection: inheritTopicOrdinals(projection, 'p.topic_id', 'cr', '        OFFSET 0\n    ) decorated'),
  };
}

export function readSetup({ counts, projection }: ReturnType<typeof readQueries>){return `
PREPARE counts(uuid,uuid,bigint,uuid[]) AS ${counts};
PREPARE projection(uuid,uuid,bigint,uuid,bigint,bigint,bigint,bool,uuid) AS ${projection};`;}
export const argsQuery=`SELECT json_build_object('org',${org},'member',${member},'revision',(SELECT membership_revision FROM users WHERE organization_id=${org} AND id=${member}),'channel',${channel},'w',(SELECT seq FROM channel_message_sequences WHERE organization_id=${org} AND channel_id=${channel}),'channels',(SELECT array_agg(id ORDER BY id)::text FROM channels WHERE organization_id=${org}));`;
export function readArgs(a:Record<string,string|number>){return {counts:`('${a.org}','${a.member}',${a.revision},'${a.channels}'::uuid[])`,projection:`('${a.org}','${a.member}',${a.revision},'${a.channel}',${a.w},NULL,51,true,NULL)`};}
export function postGrant(topics:number,initial=topics,analyze=true,preserveHistory=false) {return `
-- Post-grant history: own sends, other sends, direct Mentions and main timeline.
INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body,topic_id,created_at)
SELECT ${org},md5('new-'||c.id||'-'||g)::uuid,c.id,${initial}+1+g,
 CASE WHEN g%3=0 THEN ${member} ELSE md5('member-0')::uuid END,
 md5('new-'||c.id||'-'||g)::uuid,'new',CASE WHEN g<=${topics} THEN md5('topic-'||split_part(c.name,'-',2)||'-'||g)::uuid END,timestamptz '2026-11-01'
FROM channels c,generate_series(1,${topics}+2)g WHERE c.organization_id=${org};
INSERT INTO message_mentions (organization_id,channel_id,message_id,member_id)
SELECT organization_id,channel_id,id,${member} FROM messages WHERE organization_id=${org} AND body='new' AND seq%2=0;
UPDATE channel_message_sequences SET seq=${initial}+${topics}+3 WHERE organization_id=${org};
UPDATE topics t SET last_seq=m.seq,message_count=${preserveHistory ? 't.message_count+1' : '2'} FROM messages m WHERE m.organization_id=${org} AND m.body='new' AND m.topic_id=t.id AND t.organization_id=${org};
${analyze?'ANALYZE;':''}`;}
export const sparse=`INSERT INTO topic_read_positions (organization_id,channel_id,member_id,topic_id,read_seq)
SELECT ${org},t.channel_id,${member},t.id,t.last_seq FROM topics t WHERE t.organization_id=${org} AND split_part(t.name,' ',2)::int%10=0
ON CONFLICT (organization_id,channel_id,member_id,topic_id) DO UPDATE SET read_seq=GREATEST(topic_read_positions.read_seq,EXCLUDED.read_seq);`;

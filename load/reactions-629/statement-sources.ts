import type { Arm } from './config.ts';

const scopedPrefix = /^WITH fukulow_context AS MATERIALIZED \( ?SELECT set_config\((?:'fukulow\.organization_id'|\$\?), \$\?::uuid::text, (?:true|\$\?)\) AS id\) SELECT data\.\* FROM fukulow_context CROSS JOIN LATERAL \( ?SELECT \* FROM \(/;
const scopedSuffix = ') scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data';
const scoped = (sql: string) => sql.match(scopedPrefix) ? sql.replace(scopedPrefix, '') : '';
const discovery = (name: string) => (sql: string) => sql === `SELECT public.${name}($?)`;
const fragment = (start: string, end: string) => (sql: string) => sql.startsWith(start) && sql.endsWith(end);
const scopedFragment = (start: string, end: string) => (sql: string) => fragment(start, end)(scoped(sql).replace(/OFFSET \$\?/g, 'OFFSET 0'));

const matchesPage = (authorized: boolean) => (sql: string, arm: Arm) => {
  const start = authorized ? 'WITH access AS MATERIALIZED' : arm === 'A' ? 'WITH candidates AS' : 'WITH log_page AS MATERIALIZED';
  const access = authorized ? ' AND access.visible' : '';
  const mentions = arm === 'A'
    ? 'FROM message_mentions WHERE organization_id=$?'
    : 'FROM mention_page p JOIN message_mentions mm ON mm.organization_id=$?';
  return scopedFragment(`WITH mention_page AS MATERIALIZED (${start}`, 'ORDER BY p.event_seq' + scopedSuffix + ' ORDER BY event_seq')(sql)
    && sql.includes(`FROM channel_log WHERE organization_id=$? AND channel_id=$? AND event_seq>$? AND event_seq<=$?${access}`)
    && sql.includes(mentions)
    && sql.includes('AS history_generation')
    && sql.includes('reaction_states AS MATERIALIZED') === (arm === 'A');
};

// PostgreSQL can renumber both bind parameters and literals in representative query text.
export const statementShape = (query: string) => query.trim().replace(/\s+/g, ' ').replace(/\$\d+/g, () => '$?');

type Source = (sql: string, arm: Arm) => boolean;

// Match discriminating fragments of the actual scoped SQL on the two pinned revisions.
// PostgreSQL replaces literal constants (such as batch LIMIT and lock salt) with parameters.
export const statementSources: Readonly<Partial<Record<string, Source>>> = {
  'messages::log::authorized_page_sql (scoped, generic plan)': matchesPage(true),
  'messages::log::replay_page_sql (scoped)': matchesPage(false),
  'auth::Auth Organization session lookup': fragment(
    'SELECT s.account_id, u.id, u.name, u.role, o.name, u.membership_revision FROM account_sessions s LEFT JOIN users u',
    'WHERE s.token_hash = $? AND s.expires_at > now()'),
  'channels::is_visible_scoped': scopedFragment('SELECT visible FROM (SELECT ', ') visibility' + scopedSuffix),
  'messages::commit::lock (shared, scoped)': sql => scopedFragment(
    "WITH timeout AS MATERIALIZED (SELECT set_config(", 'FROM timeout' + scopedSuffix)(sql)
    && sql.includes("pg_advisory_xact_lock_shared(hashtextextended($?::uuid::text"),
  'SELECT seq FROM channel_message_sequences': sql =>
    sql === 'SELECT seq FROM channel_message_sequences WHERE organization_id = $? AND channel_id = $?',
  'messages::history::authorized_generation (initial + confirmation)': sql => scopedFragment(
    'SELECT (SELECT visible FROM (SELECT ', 'AS history_generation' + scopedSuffix)(sql)
    && sql.includes(') visibility) AS visible, (SELECT history_generation FROM organizations'),
  'channels::access::access_rows_sql (registration + three refreshes)': sql => scopedFragment(
    'SELECT COALESCE(', 'ORDER BY r.n' + scopedSuffix + ' ORDER BY n')(sql)
    && sql.includes('WITH ORDINALITY r(member_id,revision,channel_id,n)'),
  'channels::member_access_sql (scoped; fan_out via delivery_snapshot)': scopedFragment(
    'SELECT v.id,v.membership_revision,v.visible FROM UNNEST($?::uuid[], $?::bigint[]) candidate(id,revision) CROSS JOIN LATERAL (SELECT ',
    'OFFSET 0) v' + scopedSuffix),
  'auth::members::next_maintenance_organization': discovery('fukulow_next_maintenance_organization'),
  'auth::members::receipt_discovery_organizations': discovery('fukulow_receipt_discovery_organizations'),
  'messages::receipts::HAS_EXPIRED_SQL': sql =>
    /^WITH fukulow_context AS MATERIALIZED \( ?SELECT set_config\(.+, \$\?::uuid::text, .+\) AS id, set_config\(.+, \$\?, .+\) AS timeout \) SELECT data\.expired FROM fukulow_context CROSS JOIN LATERAL/.test(sql)
    && sql.includes('SELECT created_at FROM operation_receipts WHERE organization_id=$? ORDER BY created_at LIMIT ')
    && /AS expired WHERE fukulow_context\.id IS NOT NULL OFFSET (?:0|\$\?) \) data$/.test(sql),
  'messages::receipts::purge DELETE FROM operation_receipts': fragment(
    'WITH expired AS MATERIALIZED (SELECT actor, operation_id FROM operation_receipts',
    'DELETE FROM operation_receipts r USING expired e WHERE r.organization_id=$? AND r.actor=e.actor AND r.operation_id=e.operation_id'),
  'messages::receipts::purge_sql DELETE FROM operation_receipts': sql => fragment(
    'WITH expired AS MATERIALIZED (SELECT ctid FROM operation_receipts',
    'FROM expired)')(sql)
    && sql.includes('DELETE FROM operation_receipts r WHERE r.organization_id=$? AND r.ctid = ANY(ARRAY(SELECT ctid FROM expired))')
    && /AND EXISTS \(SELECT (?:1|\$\?) FROM expired\)$/.test(sql),
};

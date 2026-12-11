// DIAGNOSTIC / NOT EVIDENCE — execute the product query as the runtime role.
import { timings } from './probe.ts';
import type { Explain } from './counts-explain-plan.ts';
import type { Stack } from '../../slice5/stack.ts';
import type { Fixture } from '../../move/fixture.ts';

export const appRole = 'fukulow_app';
export const appOptions = '-c statement_timeout=10s -c jit=off';
export const countRelations = ['topics', 'channel_read_positions', 'topic_read_positions', 'channel_message_sequences',
  'message_append_counts', 'message_count_corrections', 'message_mentions'];
const uuid = (value: string) => {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) throw new Error('Invalid fixture UUID');
  return value;
};

export function enableForceRls(stack: Stack, relations = countRelations) {
  stack.sql(relations.map(name => `ALTER TABLE public.${name} FORCE ROW LEVEL SECURITY;`).join('\n'));
}

export function queryInputs(stack: Pick<Stack, 'sql'>, data: Pick<Fixture, 'organization' | 'channels'>, sql: string) {
  const organization = uuid(data.organization);
  // slice5.seed creates only active public Channels in this Organization. Use the product's
  // Channel order and the Part D reader's Member identity (the same Account also reads the other Organization).
  const row = JSON.parse(stack.sql(`SELECT json_build_object(
    'member', (SELECT id FROM users WHERE organization_id = '${organization}' AND name = 'Reader' AND deactivated_at IS NULL),
    'revision', (SELECT membership_revision::text FROM users WHERE organization_id = '${organization}' AND name = 'Reader'),
    'channels', (SELECT json_agg(id ORDER BY lower(name COLLATE "C"), id) FROM channels WHERE organization_id = '${organization}'
      AND kind = 'channel' AND visibility = 'public' AND archived_at IS NULL),
    'topics', (SELECT count(*) FROM topics WHERE organization_id = '${organization}'),
    'mentionRows', (SELECT count(*) FROM message_mentions mm JOIN users u
      ON (u.organization_id, u.id) = (mm.organization_id, mm.member_id)
      WHERE mm.organization_id = '${organization}' AND u.name = 'Reader'));`)) as {
    member: string; revision: string; channels: string[]; topics: number; mentionRows: number;
  };
  const channels = row.channels.map(uuid);
  if (channels.length !== data.channels.length || !data.channels.every(id => channels.includes(id)) ||
    !/^\d+$/.test(row.revision)) throw new Error('Part D reader or Channel fixture differs');
  const values = [organization, uuid(row.member), row.revision, `{${channels.join(',')}}`];
  const bindNames = ['org', 'reader', 'revision', 'channels'];
  const begin = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT set_config('fukulow.organization_id', '${organization}', true);`;
  const prepare = `PREPARE list_counts(uuid, uuid, bigint, uuid[]) AS\n${sql};`;
  const execute = `EXECUTE list_counts(${values.map(value => `'${value}'`).join(', ')});`;
  const bindings = bindNames.flatMap((name, i) => ['-D', `${name}=${values[i]}`]);
  const benchSql = sql.replace(/\$(\d+)/g, (_, parameter: string) => {
    if (!/^[1-4]$/.test(parameter)) throw new Error(`Unexpected parameter $${parameter}`);
    return ':' + bindNames[Number(parameter) - 1];
  });
  const bench = `-- DIAGNOSTIC / NOT EVIDENCE
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT set_config('fukulow.organization_id', :org, true);
${benchSql};
COMMIT;
`;
  return { organization, member: row.member, revision: row.revision, channels, topics: row.topics, mentionRows: row.mentionRows, begin, prepare, execute, bindings, bench };
}

type Inputs = ReturnType<typeof queryInputs>;

export const roleCheck = (organization: string, relations = countRelations) => `SELECT json_build_object(
  'sessionUser', session_user, 'currentUser', current_user, 'rowSecurity', current_setting('row_security'),
  'organization', fukulow_current_org(), 'isolation', current_setting('transaction_isolation'),
  'readOnly', current_setting('transaction_read_only'), 'statementTimeout', current_setting('statement_timeout'),
  'jit', current_setting('jit'), 'planCacheMode', current_setting('plan_cache_mode'),
  'foreignChannels', (SELECT count(*) FROM channels WHERE organization_id <> '${uuid(organization)}'),
  'tables', (SELECT json_agg(json_build_object('name', relname, 'force', relforcerowsecurity, 'active', row_security_active(oid))
    ORDER BY relname) FROM pg_class WHERE relnamespace = 'public'::regnamespace
    AND relname IN (${relations.map(name => `'${name}'`).join(', ')})));\n`;

export function checkRole(raw: string, organization: string, relations = countRelations) {
  const state = JSON.parse(raw) as {
    sessionUser: string; currentUser: string; rowSecurity: string; organization: string;
    isolation: string; readOnly: string; statementTimeout: string; jit: string; foreignChannels: number; planCacheMode: string;
    tables: { force: boolean; active: boolean }[];
  };
  if (state.sessionUser !== appRole || state.currentUser !== appRole || state.organization !== organization ||
    state.rowSecurity !== 'on' || state.isolation !== 'repeatable read' || state.readOnly !== 'on' ||
    state.statementTimeout !== '10s' || state.jit !== 'off' ||
    state.foreignChannels !== 0 || state.tables.length !== relations.length ||
    state.tables.some(table => !table.force || !table.active)) throw new Error('Runtime role, RLS or transaction context differs');
  return state;
}

const explain = 'EXPLAIN (ANALYZE, BUFFERS, TIMING, VERBOSE, SETTINGS, FORMAT JSON)';
const timed = (query: string) => `\\timing on\n${query}\n\\timing off`;

export function autoExplainSql(query: Pick<Inputs, 'prepare' | 'begin' | 'execute'>) {
  const transaction = `${query.begin}\n${query.execute}\nCOMMIT;\n`;
  return `SET client_min_messages = warning;\nSET application_name = '519-auto-explain';\n${query.prepare}\n` +
    transaction.repeat(5) + 'SET client_min_messages = log;\n' + transaction;
}

export function serialSql(query: Pick<Inputs, 'begin' | 'prepare' | 'execute'>, runs: number, name = 'list_counts') {
  const transaction = (name: string, execute: string) =>
    `${query.begin}\n\\echo ${name}\n${execute}\n\\echo END\nCOMMIT;`;
  return [query.prepare, transaction('WARM', query.execute),
    ...Array.from({ length: runs }, (_, i) => {
      const plan = transaction('PLAN', timed(`${explain} ${query.execute}`));
      const plain = transaction('PLAIN', timed(query.execute));
      return (i % 2 === 0 ? [plan, plain] : [plain, plan]).join('\n');
    }),
    `\\echo PREPARED
SELECT row_to_json(p) FROM (SELECT parameter_types, generic_plans, custom_plans
 FROM pg_prepared_statements WHERE name = '${name}') p;
\\echo END`,
  ].join('\n');
}

export function serialBlocks(output: string, name: string) {
  return [...output.matchAll(new RegExp(`^${name}\\n([\\s\\S]*?)^END$`, 'gm'))].map(match => match[1].trim());
}

export function parseSerial(output: string, runs: number, channelCount: number) {
  const blocks = (name: string) => serialBlocks(output, name);
  const warm = blocks('WARM')[0]?.split('\n').map(line => line.split('|'));
  if (warm?.length !== channelCount || warm.some(row => row.length !== 9 || row[3] !== 'f' || row[8] !== 'f'))
    throw new Error('Warm-up did not return a complete Channel list without count drift');
  const plans = blocks('PLAN').map(block => ({
    plan: (JSON.parse(block.replace(/^Time: .*$/m, '')) as Explain[])[0], ms: timings(block)[0],
  }));
  const plainMs = blocks('PLAIN').flatMap(timings);
  if (plans.length !== runs || plainMs.length !== runs ||
    plans.some(({ plan, ms }) => !Number.isFinite(plan?.['Execution Time']) || !Number.isFinite(ms)))
    throw new Error('Serial execution sample count differs');
  return {
    plans, plainMs, prepared: JSON.parse(blocks('PREPARED')[0]),
    unread: warm.reduce((sum, row) => sum + Number(row[5]), 0),
    mentionUnread: warm.reduce((sum, row) => sum + Number(row[7]), 0),
  };
}

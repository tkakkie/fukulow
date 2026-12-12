import { setTimeout as delay } from 'node:timers/promises';
import type { Stack } from '../../slice5/stack.ts';
import { captureSettings, loggedPlan, type CapturedPlan } from '../1579-channel-list/capture.ts';
import { getList, is2xx } from '../1579-channel-list/http-samples.ts';
import type { Artifacts } from '../519-unread-counts/counts-explain-bench.ts';
import { appRole } from '../519-unread-counts/counts-explain-sql.ts';

export const begin = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
export const rollback = 'ROLLBACK';
type LogRow = { user?: string; session_id?: string; message: string; detail?: string };
type LoggedStatement = { sql: string; detail?: string; plan?: CapturedPlan };
type Expected = { organization: string; member: string; revision: string; candidate: boolean };

const contextSql = "SELECT set_config('fukulow.organization_id', $1, true)";
const memberSql = 'SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL AND id = $2 AND membership_revision = $3';
const roleSql = `SELECT role FROM (${memberSql}) u`;
const generationSql = 'SELECT generation FROM member_section_generations WHERE organization_id=$1 AND member_id=$2';
const muteSql = 'SELECT channel_id FROM channel_mutes WHERE organization_id=$1 AND member_id=$2';
const sectionSql = 'SELECT id, name FROM member_sections WHERE organization_id=$1 AND member_id=$2 ORDER BY position, id';
const visibleSql = `SELECT c.id, p.section_id FROM (${memberSql}) u
         JOIN channels c ON c.organization_id=$1 AND c.kind='channel'
         LEFT JOIN LATERAL (
             SELECT section_id, position FROM member_section_placements
             WHERE organization_id=$1 AND member_id=$2 AND channel_id=c.id OFFSET 0
         ) p ON true
         WHERE ((c.kind='channel' AND c.visibility = 'public' AND u.role IN ('owner','admin','member')) OR (u.role IN ('owner','admin','member','guest') AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.organization_id = c.organization_id AND cm.channel_id = c.id AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id))))) AND c.archived_at IS NULL
         ORDER BY p.position NULLS LAST, CASE WHEN p.position IS NULL THEN lower(c.name COLLATE "C") END, c.id`;

function layoutTransactions(log: string) {
  const active = new Map<string, LoggedStatement[]>();
  const layouts: LoggedStatement[][] = [];
  for (const line of log.split('\n').filter(Boolean)) {
    const { user, session_id: session, message, detail } = JSON.parse(line) as LogRow;
    if (user !== appRole || !session) continue;
    const sql = /^(?:statement:|execute [^:\n]+:) ([\s\S]+)$/.exec(message)?.[1];
    if (sql === begin) {
      active.set(session, [{ sql }]);
      continue;
    }
    const transaction = active.get(session);
    if (!transaction) continue;
    if (sql) {
      transaction.push({ sql, detail });
      if (sql === rollback || sql === 'COMMIT') {
        // Authentication also opens a read-only snapshot for the Member lookup.
        if (transaction.some(statement => statement.sql === sectionSql)) layouts.push(transaction);
        active.delete(session);
      }
    } else {
      const plan = loggedPlan(message);
      if (plan) {
        const statement = transaction[transaction.length - 1];
        if (statement.plan || statement.sql !== plan['Query Text']) throw new Error('auto_explain plan does not match log_statement');
        statement.plan = plan;
      }
    }
  }
  return layouts;
}

export function parseCapture(log: string, { organization, member, revision, candidate }: Expected) {
  const layouts = layoutTransactions(log);
  if (!layouts.length) return;
  if (layouts.length !== 1) throw new Error('Expected one GET /me/sections transaction');
  const layout = layouts[0];
  const statements = layout.slice(1, -1);
  const orgMember = [organization, member];
  const memberBind = [...orgMember, revision];
  const expected = [
    { sql: contextSql, args: [organization] },
    { sql: roleSql, args: memberBind },
    { sql: generationSql, args: orgMember },
    { sql: sectionSql, args: orgMember },
    ...(candidate ? [{ sql: muteSql, args: orgMember }] : []),
    { sql: visibleSql, args: memberBind },
  ];
  if (layout.at(-1)?.sql !== rollback || statements.length !== expected.length)
    throw new Error('Layout snapshot is incomplete or does not end in ROLLBACK');
  return {
    begin: layout[0].sql, rollback: layout[layout.length - 1].sql,
    queries: statements.map(({ sql, detail, plan }, i) => {
      const { sql: expectedSql, args } = expected[i];
      const parameters = args.map((arg, j) => `$${j + 1} = '${arg}'`).join(', ');
      if (sql !== expectedSql || detail !== 'Parameters: ' + parameters || !plan?.Plan?.['Node Type'] || plan['Query Parameters'] !== parameters)
        throw new Error('Layout statement, parameters or auto_explain plan differs at statement ' + (i + 1));
      return { sql, args, plan };
    }),
  };
}

export type Captured = NonNullable<ReturnType<typeof parseCapture>>;

export async function capture(stack: Stack, reader: { url: string; token: string }, expected: Expected,
  artifacts: Artifacts, signal: AbortSignal, startApp: () => void) {
  const settings = { ...captureSettings, log_statement: 'all', log_parameter_max_length: '-1' };
  stack.dc('stop', 'app');
  stack.sql(Object.entries(settings).map(([key, value]) => `ALTER ROLE ${appRole} SET ${key} = '${value}';`).join('\n'));
  try {
    startApp();
    const port = stack.dc('port', 'app', '8080');
    const url = new URL(new URL(reader.url).pathname, 'http://' + port).href;
    const [file, offset] = stack.sql("SELECT pg_current_logfile('jsonlog'), (pg_stat_file(pg_current_logfile('jsonlog'))).size;").split('|');
    if (!/^log\/[a-zA-Z0-9_.-]+\.json$/.test(file) || !/^\d+$/.test(offset)) throw new Error('PostgreSQL JSON log not available');
    const { body, sample } = await getList({ ...reader, url }, signal);
    // The logging collector can flush after the app sends its HTTP response.
    let log = '';
    const deadline = performance.now() + 5000;
    try {
      do {
        const raw = stack.sql(`SELECT pg_read_file('${file}', ${offset}, 4000000) || 'eof';`).slice(0, -3);
        log = raw.slice(0, raw.lastIndexOf('\n') + 1);
        const query = parseCapture(log, expected);
        if (query) {
          artifacts.json('capture.json', { query, sample });
          if (body && is2xx(sample[0])) artifacts.text('capture-body.json', body.toString('utf8'));
          return { query, body, sample };
        }
        await delay(25, undefined, { signal });
      } while (performance.now() < deadline);
      throw new Error('Missing complete GET /me/sections SQL capture');
    } finally {
      artifacts.text('capture-postgres.jsonl', log);
    }
  } finally {
    stack.dc('stop', 'app');
    stack.sql(Object.keys(settings).map(key => `ALTER ROLE ${appRole} RESET ${key};`).join('\n'));
  }
}

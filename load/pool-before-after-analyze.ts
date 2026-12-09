// #519: the seed is one bulk transaction, so before this step the planner had no statistics
// (reltuples -1). sqlx's prepared Session lookup then switched to a generic plan that
// scanned every Member. Keep the Session lookup check after maintenance in both arms.
export const legacyCondition = 'seed-analyzed: VACUUM (ANALYZE) after the seed COMMIT, before load (#519); not directly comparable with earlier runs';
export const condition = 'seed-analyzed v2: VACUUM (ANALYZE) after seed COMMIT except public.message_append_counts (#519)';

// Preserve database-wide maintenance for the other relations. Either VACUUM or ANALYZE
// can record zero tuples on the empty counter table and induce a cached scan per Channel.
export const seedMaintenance = `SELECT 'VACUUM (ANALYZE) ' || string_agg(format('%I.%I', n.nspname, c.relname), ', ' ORDER BY c.oid)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'm', 'p') AND c.relpersistence <> 't'
  AND (n.nspname, c.relname) <> ('public', 'message_append_counts')
\\gexec`;

// The pinned B schema predates this table. psql skips parsing the count on that schema.
export const appendCountsQuery = `SELECT to_regclass('public.message_append_counts') IS NOT NULL AS has_append_counts \\gset
\\if :has_append_counts
SELECT json_build_object('captured_at', clock_timestamp(), 'relpages', c.relpages, 'reltuples', c.reltuples,
  'row_count', (SELECT count(*) FROM public.message_append_counts),
  'last_vacuum', s.last_vacuum, 'last_autovacuum', s.last_autovacuum,
  'last_analyze', s.last_analyze, 'last_autoanalyze', s.last_autoanalyze)
FROM pg_class c JOIN pg_stat_user_tables s ON s.relid = c.oid
WHERE c.oid = 'public.message_append_counts'::regclass;
\\else
SELECT json_build_object('captured_at', clock_timestamp(), 'absent', true);
\\endif`;

const maintenanceTimestamps = ['last_vacuum', 'last_autovacuum', 'last_analyze', 'last_autoanalyze'];
export function appendCountsProblem(value: unknown, expected: boolean): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return 'Missing message_append_counts statistics';
  const state = value as Record<string, unknown>;
  if (typeof state.captured_at !== 'string') return 'Missing message_append_counts capture time';
  if (state.absent === true)
    return expected ? 'Missing message_append_counts table' : undefined;
  if (typeof state.row_count !== 'number' || !Number.isSafeInteger(state.row_count) || state.row_count < 0 ||
      typeof state.relpages !== 'number' || !Number.isSafeInteger(state.relpages) || state.relpages < 0 ||
      typeof state.reltuples !== 'number' || !Number.isFinite(state.reltuples) ||
      maintenanceTimestamps.some(key => state[key] !== null && typeof state[key] !== 'string'))
    return 'Missing or invalid message_append_counts statistics';
  if (state.row_count !== 0) return 'message_append_counts must be empty before load';
  if (state.reltuples !== -1) return `Empty message_append_counts has reltuples=${state.reltuples}`;
  const maintained = maintenanceTimestamps.find(key => state[key] !== null);
  if (maintained) return `Empty message_append_counts has a non-null ${maintained} timestamp`;
}

// The Session lookup from server/src/auth.rs, identical at B 956f91e, A 7e3762a and main.
export const sessionLookup = 'SELECT s.account_id, u.id, u.name, u.role, o.name, u.membership_revision '
  + 'FROM account_sessions s LEFT JOIN users u ON u.account_id = s.account_id '
  + 'AND u.organization_id = $2 AND u.deactivated_at IS NULL '
  + 'LEFT JOIN organizations o ON o.organization_id = u.organization_id '
  + 'WHERE s.token_hash = $1 AND s.expires_at > now()';

export const tables = ['accounts', 'users', 'account_sessions', 'organizations', 'channels'] as const;
type Table = typeof tables[number];
export type TableStats = { relname: string; reltuples: number; last_vacuum: string | null; last_analyze: string | null;
  vacuumed_after_start: boolean | null; analyzed_after_start: boolean | null };

// Seeded rows: 4,000 Members + owner + reader; one Session per Member (owner and reader add more).
export function minimumRows(members: number, channels: number): Record<Table, number> {
  return { accounts: members + 2, users: members + 2, account_sessions: members, organizations: 2, channels };
}

// The freshness comparison stays in SQL so timestamptz keeps its microseconds.
const pgTime = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;
export function statsQuery(startedAt: string) {
  if (!pgTime.test(startedAt)) throw new Error('Invalid VACUUM start time');
  return `SELECT coalesce(json_agg(json_build_object('relname',c.relname,'reltuples',c.reltuples,
  'last_vacuum',s.last_vacuum,'last_analyze',s.last_analyze,
  'vacuumed_after_start',s.last_vacuum >= '${startedAt}'::timestamptz,
  'analyzed_after_start',s.last_analyze >= '${startedAt}'::timestamptz) ORDER BY c.relname),'[]')
  FROM pg_class c JOIN pg_stat_user_tables s ON s.relid=c.oid
  WHERE s.schemaname='public' AND c.relname IN (${tables.map(t => `'${t}'`).join(',')})`;
}

export function statsReasons(rows: TableStats[], minimum: Record<Table, number>): string[] {
  const reasons: string[] = [];
  for (const table of tables) {
    const row = rows.find(r => r.relname === table);
    if (!row) { reasons.push(`${table}: no statistics row`); continue; }
    if (row.vacuumed_after_start !== true) reasons.push(`${table}: not vacuumed by this step`);
    if (row.analyzed_after_start !== true) reasons.push(`${table}: not analyzed by this step`);
    if (!(row.reltuples >= minimum[table])) reasons.push(`${table}: reltuples ${row.reltuples} < ${minimum[table]}`);
  }
  return reasons;
}

// Runs as the runtime role under RLS, in the app's REPEATABLE READ READ ONLY snapshot with the
// transaction-local Organization context (database::organization_read_only).
export function planQuery(organization: string, token: string, mode: 'force_custom_plan' | 'force_generic_plan') {
  if (!/^[0-9a-f-]{36}$/.test(organization) || !/^[0-9a-f]{64}$/.test(token)) throw new Error('Invalid plan check input');
  return `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT set_config('fukulow.organization_id','${organization}',true) \\g /dev/null
SET LOCAL plan_cache_mode = ${mode};
PREPARE session_lookup(bytea, uuid) AS ${sessionLookup};
EXPLAIN (FORMAT JSON) EXECUTE session_lookup(sha256(convert_to('${token}','UTF8')), '${organization}');
ROLLBACK;`;
}

type PlanNode = { 'Node Type': string; 'Parent Relationship'?: string; 'Relation Name'?: string; 'Index Name'?: string; 'Index Cond'?: string; Plans?: PlanNode[] };
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
// The join itself, without RLS policy SubPlans/InitPlans (the organizations policy reads users too).
const joinNodes = (node: PlanNode): PlanNode[] =>
  [node, ...(node.Plans ?? []).filter(c => !['SubPlan', 'InitPlan'].includes(c['Parent Relationship'] ?? '')).flatMap(joinNodes)];

// The good plan reads users through users_account_id. A scan of every Member
// (Seq Scan, or the users_directory_order index on main) is the #519 artifact.
export function planReasons(explain: unknown): string[] {
  const root = (explain as { Plan?: PlanNode }[] | undefined)?.[0]?.Plan;
  if (!root || typeof root['Node Type'] !== 'string') return ['no plan'];
  const nodes = walk(root);
  const reasons: string[] = [];
  const joined = joinNodes(root).filter(n => n['Relation Name'] === 'users').length;
  if (joined !== 1) reasons.push(`users joined ${joined} times`);
  // Every users read must seek users_account_id. The join's read must be bounded by the Session's
  // account (s.account_id); a policy SubPlan may seek any account_id. A bitmap scan is checked on
  // every index leaf, so a BitmapOr cannot pair an account seek with a whole-Organization read.
  const inJoin = new Set(joinNodes(root));
  const joinCond = /(^|[^a-z_.])(u\.)?account_id = s\.account_id\b/, anyCond = /(^|[^a-z_.])(u\.)?account_id = /;
  for (const n of nodes.filter(x => x['Relation Name'] === 'users')) {
    const leaves = n['Node Type'] === 'Bitmap Heap Scan' ? walk(n).slice(1).filter(c => c['Node Type'] === 'Bitmap Index Scan') : [n];
    const cond = inJoin.has(n) ? joinCond : anyCond;
    if (!leaves.length || leaves.some(l => l['Index Name'] !== 'users_account_id')) {
      reasons.push(`users read by ${n['Node Type']}${n['Index Name'] ? ' on ' + n['Index Name'] : ''}`);
    } else if (leaves.some(l => !cond.test(l['Index Cond'] ?? ''))) {
      reasons.push(inJoin.has(n) ? 'users_account_id not bounded by s.account_id' : 'users_account_id without an account_id Index Cond');
    }
  }
  for (const n of nodes) {
    if (n['Node Type'] === 'Seq Scan' && ['users', 'account_sessions'].includes(n['Relation Name'] ?? '')) reasons.push(`Seq Scan on ${n['Relation Name']}`);
  }
  return reasons;
}

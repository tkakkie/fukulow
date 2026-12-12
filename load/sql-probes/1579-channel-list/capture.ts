import { setTimeout as delay } from 'node:timers/promises';
import type { Stack } from '../../slice5/stack.ts';
import { appRole } from '../519-unread-counts/counts-explain-sql.ts';
import type { Artifacts } from '../519-unread-counts/counts-explain-bench.ts';
import type { Explain } from '../519-unread-counts/counts-explain-plan.ts';
import { checkBody } from './body.ts';
import { getList, is2xx, type Reader } from './http-samples.ts';

export const logOptions = ['-c', 'logging_collector=on', '-c', 'log_destination=jsonlog'];
export const captureSettings = {
  session_preload_libraries: 'auto_explain', 'auto_explain.log_min_duration': '0',
  'auto_explain.log_analyze': 'on', 'auto_explain.log_buffers': 'on', 'auto_explain.log_verbose': 'on',
  'auto_explain.log_settings': 'on', 'auto_explain.log_format': 'json', 'auto_explain.log_parameter_max_length': '-1',
};

export type CapturedPlan = { 'Query Text': string; 'Query Parameters': string; Plan: Explain['Plan'] };
export function loggedPlan(message: string): CapturedPlan | undefined {
  const plan = /^duration: .*? ms\s+plan:\s+([\s\S]+)$/.exec(message);
  if (!plan) return;
  const raw = JSON.parse(plan[1]) as CapturedPlan | CapturedPlan[];
  return Array.isArray(raw) ? raw[0] : raw;
}

export function listPlans(log: string): CapturedPlan[] {
  return log.split('\n').filter(Boolean).flatMap(line => {
    const { message } = JSON.parse(line) as { message?: string };
    const value = loggedPlan(message ?? '');
    if (!value) return [];
    const sql = value['Query Text'];
    return sql?.startsWith('SELECT c.id, c.name,') &&
      sql.includes('LEFT JOIN channels c') && sql.includes('ORDER BY lower(c.name COLLATE "C"), c.id') ? [value] : [];
  });
}

const bindPattern = /^\$1 = '([a-f0-9-]{36})', \$2 = '([a-f0-9-]{36})', \$3 = '(\d+)', \$4 = 'f'$/;
export function validateCapture(plan: CapturedPlan, expected: { organization: string; member: string; revision: string }) {
  const bind = bindPattern.exec(plan['Query Parameters']);
  if (!bind || bind[1] !== expected.organization || bind[2] !== expected.member || bind[3] !== expected.revision)
    throw new Error('Captured list statement binds differ from the D reader and archived=false');
  return { sql: plan['Query Text'], args: [bind[1], bind[2], bind[3], 'f'] };
}

export async function capture(stack: Stack, reader: Reader, expected: Parameters<typeof validateCapture>[1],
  artifacts: Artifacts, signal: AbortSignal, startApp: () => void) {
  stack.dc('stop', 'app');
  stack.sql(Object.entries(captureSettings).map(([key, value]) => `ALTER ROLE ${appRole} SET ${key} = '${value}';`).join('\n'));
  try {
    startApp();
    const port = stack.dc('port', 'app', '8080');
    const url = new URL(new URL(reader.url).pathname, 'http://' + port).href;
    const [file, offset] = stack.sql("SELECT pg_current_logfile('jsonlog'), (pg_stat_file(pg_current_logfile('jsonlog'))).size;").split('|');
    if (!/^log\/[a-zA-Z0-9_.-]+\.json$/.test(file) || !/^\d+$/.test(offset)) throw new Error('PostgreSQL JSON log not available');
    const { body, sample } = await getList({ ...reader, url }, signal);
    // The logging collector can flush after the application has sent its response.
    let log = '', plans: CapturedPlan[] = [];
    const deadline = performance.now() + 5000;
    do {
      const raw = stack.sql(`SELECT pg_read_file('${file}', ${offset}, 4000000) || 'eof';`).slice(0, -3);
      log = raw.slice(0, raw.lastIndexOf('\n') + 1);
      plans = listPlans(log);
      if (plans.length) break;
      await delay(25, undefined, { signal });
    } while (performance.now() < deadline);
    artifacts.text('auto-explain.jsonl', log + '\n');
    if (plans.length !== 1 || !plans[0].Plan) throw new Error('Expected exactly one auto_explain list plan from GET /channels');
    const query = validateCapture(plans[0], expected);
    const evidence = body && is2xx(sample[0]) ? checkBody(body, reader.fixture, reader.variant) : null;
    if (body && evidence) artifacts.text('capture-body.json', body.toString('utf8') + '\n');
    artifacts.json('capture.json', { query, sample, evidence, plan: plans[0] });
    return { query, sample, evidence };
  } finally {
    stack.dc('stop', 'app');
    stack.sql(Object.keys(captureSettings).map(key => `ALTER ROLE ${appRole} RESET ${key};`).join('\n'));
  }
}

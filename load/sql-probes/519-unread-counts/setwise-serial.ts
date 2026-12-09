// DIAGNOSTIC / NOT EVIDENCE — execute the product query as the runtime role.
import { timings } from './probe.ts';
import type { Explain } from './setwise-plan.ts';
type SerialInputs = { begin: string; prepare: string; execute: string };

const explain = 'EXPLAIN (ANALYZE, BUFFERS, TIMING, VERBOSE, SETTINGS, FORMAT JSON)';
const timed = (query: string) => `\\timing on\n${query}\n\\timing off`;

export function autoExplainSql(query: SerialInputs) {
  const transaction = `${query.begin}\n${query.execute}\nCOMMIT;\n`;
  return `SET client_min_messages = warning;\nSET application_name = '519-auto-explain';\n${query.prepare}\n` +
    transaction.repeat(5) + 'SET client_min_messages = log;\n' + transaction;
}

export function serialSql(query: SerialInputs, runs: number) {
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
 FROM pg_prepared_statements WHERE name = 'list_counts') p;
\\echo END`,
  ].join('\n');
}

export function parseSerial(output: string, runs: number, channelCount: number) {
  const blocks = (name: string) => [...output.matchAll(new RegExp(`^${name}\\n([\\s\\S]*?)^END$`, 'gm'))].map(match => match[1].trim());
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

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Sql } from '../d3r/engine.ts';
import { db, full, modelLabel } from './design.ts';
import { modelTiming, type ModelTiming } from './model-timing.ts';
import { scheduler, type Dispatch } from './model-schedule.ts';
import { modelSql, type Target } from './model-sql.ts';
import { withSession } from './session.ts';

const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export async function planModel(sql: Sql) {
  await sql('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;');
  const population = Number(await sql('SELECT count(*) FROM public.messages WHERE NOT deleted;'));
  assert.ok(Number.isSafeInteger(population) && population > 0, 'Invalid MODEL population');
  const edit = Math.floor(population * full.editPercent / 100);
  const remove = Math.floor(population * full.deletePercent / 100);
  // Select unique rows from one stable ordering. Shuffle the interleaving with a different salt.
  const raw = await sql(`WITH picked AS MATERIALIZED (
    SELECT organization_id, id, md5(concat_ws('/', ${full.seed}, 'target', organization_id, id)) COLLATE "C" AS draw
    FROM public.messages WHERE NOT deleted
    ORDER BY draw, organization_id, id LIMIT ${edit + remove}
  ), assigned AS (
    SELECT organization_id, id, CASE WHEN row_number() OVER (ORDER BY draw, organization_id, id) <= ${edit}
      THEN 'Edit' ELSE 'Delete' END AS kind
    FROM picked
  )
  SELECT kind, organization_id, id FROM assigned
  ORDER BY md5(concat_ws('/', ${full.seed}, 'interleave', organization_id, id)) COLLATE "C", organization_id, id;`);
  await sql('COMMIT;');
  const targets: Target[] = raw.split('\n').map(line => {
    const [kind, organization, message] = line.split('|');
    assert.ok((kind === 'Edit' || kind === 'Delete') && id.test(organization) && id.test(message), 'Invalid MODEL target');
    return {kind, organization, message};
  });
  assert.equal(targets.filter(row => row.kind === 'Edit').length, edit, 'Missing Edit MODEL targets');
  assert.equal(targets.filter(row => row.kind === 'Delete').length, remove, 'Missing Delete MODEL targets');
  assert.equal(new Set(targets.map(t => `${t.organization}/${t.message}`)).size, targets.length, 'Repeated MODEL target');
  assert.ok(targets.length <= full.rate * full.modelSeconds, 'MODEL exceeds its rate cap');
  return {label: modelLabel, seed: full.seed, population, planned: {edit, delete: remove, total: edit + remove}, targets};
}
export type ModelPlan = Omit<Awaited<ReturnType<typeof planModel>>, 'targets'>;

export function validateModelResult(target: Target, result: string) {
  const updated = `${target.organization}\n${target.message}`;
  if (target.kind === 'Delete') {
    assert.equal(result, updated, 'MODEL did not update its selected Message');
    return;
  }
  const [organization, message, counts, ...rest] = result.split('\n');
  assert.equal(`${organization}\n${message}`, updated, 'MODEL did not update its selected Message');
  const fields = counts?.split('|') ?? [];
  assert.ok(rest.length === 0 && fields.length === 4 &&
    fields.every(value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value))),
    'Missing or malformed MODEL Edit term row counts');
  assert.equal(fields[0], fields[3], 'MODEL Edit deleted term count differs from product expectation');
}

async function sessions<T>(container: string, count: number, work: (sql: Sql[]) => Promise<T>,
  open: Sql[] = []): Promise<T> {
  if (open.length === count) return work(open);
  return withSession(container, db, true, modelLabel, async sql => {
    assert.equal(await sql('SELECT 1;'), '1');
    return sessions(container, count, work, [...open, sql]);
  });
}

export async function runModel(container: string, targets: Target[], bodies: string[], smoke: boolean,
  runWindow: (work: (start: number, signal: AbortSignal) => Promise<void>) => Promise<void>,
  recordTiming: (timing: ModelTiming) => void) {
  const dispatchUs: number[] = [];
  let originUs = 0;
  const achieved = {edit: 0, delete: 0, total: 0};
  await sessions(container, smoke ? 1 : full.modelSessions, async connections => {
    await runWindow(async (start, signal) => {
      const available = [...connections];
      const active = new Set<Promise<void>>();
      const errors: unknown[] = [];
      const timing = smoke ? undefined : modelTiming(start, full.modelSeconds, connections.length);
      const startUs = originUs = Math.ceil(start * 1000);
      const schedule = scheduler(startUs, targets.length, signal);
      try {
        try {
          for (const [index, target] of targets.entries()) {
            signal.throwIfAborted();
            if (errors.length) throw errors[0];
            if (!available.length) await Promise.race(active);
            if (errors.length) throw errors[0];
            const statement = modelSql(target, bodies[index % bodies.length]);
            const dispatch = (slot?: Dispatch) => {
              if (errors.length) throw errors[0];
              const sql = available.pop()!;
              const result = sql(statement);
              let completed: ((endedMs: number) => void) | undefined;
              if (slot && timing) {
                dispatchUs.push(slot.actualUs);
                completed = timing.dispatch(target.kind, (startUs + slot.plannedUs) / 1000,
                  (startUs + slot.actualUs) / 1000);
              }
              const task = result.then(output => {
                validateModelResult(target, output);
                achieved[target.kind === 'Edit' ? 'edit' : 'delete']++;
                achieved.total++;
              }).catch(error => { errors.push(error); }).finally(() => {
                active.delete(task);
                available.push(sql);
                completed?.(performance.now());
              });
              active.add(task);
            };
            if (smoke) dispatch();
            else if (!await schedule(index, dispatch)) break;
          }
        } finally {
          await Promise.all(active);
        }
        if (errors.length) throw errors[0];
        if (!smoke) await delay(Math.max(1, start + full.modelSeconds * 1000 - performance.now()), undefined, {signal});
      } finally {
        if (timing) recordTiming(timing.finish(performance.now()));
      }
    });
  });
  return {label: modelLabel, achieved, dispatchOriginUs: smoke ? null : originUs, dispatchUs,
    achievedPerSecond: smoke ? null : achieved.total / full.modelSeconds};
}

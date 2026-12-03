import { type Names } from '../d3r-churn/cluster.ts';
import { db } from '../d3r-churn/design.ts';
import { verifyProduct } from '../d3r-churn/manifest.ts';
import { withSession } from '../d3r-churn/session.ts';
import { fixture } from './fixture.ts';
import type { Options } from './options.ts';
import { phasePlan, runPhase } from './phase.ts';
import { log, readProgress, writeProgress } from './report.ts';
import { sampler } from './sampling.ts';
import { phaseIds, planTargets } from './targets.ts';

export const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function worker(args: Options, resources: Names, session?: string) {
  const run = readProgress(args.out);
  const enter = (stage: string) => {
    run.current = stage;
    writeProgress(args.out, run);
    log(stage);
  };
  try {
    enter(args.smoke ? 'Preparing fresh Phase A fixture' : 'Restoring verified Phase A backfill');
    verifyProduct();
    const {info, bodyPool} = await fixture(args, resources, session);
    run.fixture = info;
    enter('Planning disjoint W2 model targets');
    await withSession(resources.client, db, false, 'WAL diagnostic owner', async sql => {
      const targets = await planTargets(sql, args.operations);
      const read = await sampler(sql);
      for (const id of phaseIds) {
        const phase = phasePlan(id, targets[id]);
        run.phases.push(phase);
        enter(`${id} ${id.startsWith('E') ? 'Edit' : id === 'D1' ? 'Delete' : 'mix'}`);
        await runPhase(resources.client, sql, read, phase, bodyPool);
        writeProgress(args.out, run);
      }
    });
    delete run.current;
  } catch (error) {
    run.errors.push(`${run.current ?? 'Worker'} — ${reason(error)}`);
    log(run.errors.at(-1) ?? 'Worker stopped', true);
    process.exitCode = 1;
  } finally {
    writeProgress(args.out, run);
  }
}

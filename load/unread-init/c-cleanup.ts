import { setTimeout as delay } from 'node:timers/promises';
import { boundedExec } from '../reactions-629/bounded-exec.ts';

type Docker = (args: string[], deadline: number, input?: string) => Promise<string>;
export const boundedDocker: Docker = (args, deadline, input) =>
  boundedExec('docker', args, { deadline, now: () => performance.now() }, input);

const ownedSql = (query: string) => `
${query} FROM pg_stat_activity
WHERE backend_type='client backend' AND pid<>pg_backend_pid();`;

export async function cancelBackends(name: string, deadline: number, docker = boundedDocker) {
  const statements = {
    blockers: `SELECT to_jsonb(a) || jsonb_build_object('blockers',pg_blocking_pids(a.pid),
        'locks',(SELECT jsonb_agg(l) FROM (SELECT locktype,mode,granted,database,relation,classid,objid
          FROM pg_locks WHERE pid=a.pid) l))
      FROM (SELECT pid,datname,application_name,state,wait_event_type,wait_event,query_start,xact_start,
        left(query,16384) query,backend_type FROM pg_stat_activity) a
      WHERE backend_type='client backend' AND pid<>pg_backend_pid();`,
    cancelled: ownedSql('SELECT pid, pg_cancel_backend(pid)'),
    terminated: ownedSql('SELECT pid, pg_terminate_backend(pid, 500)'),
    remaining: ownedSql('SELECT pid, datname, state'),
  };
  const evidence: Record<string, string> = {};
  for (const [key, sql] of Object.entries(statements)) {
    try {
      evidence[key] = await docker(['exec', '-i', name, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'],
        Math.min(deadline, performance.now() + 3000), sql);
    } catch (error) {
      evidence[key] = String(error);
    }
  }
  return evidence;
}

export async function removeContainer(name: string, deadline: number, mayBeStarting: boolean,
    docker = boundedDocker, settleMs = 15_000) {
  const args = ['ps', '-a', '--filter', `name=^/${name}$`, '--format', '{{.Names}}'];
  const until = performance.now() + (mayBeStarting ? settleMs : 0);
  for (;;) {
    const found = (await docker(args, deadline)).split('\n').includes(name);
    if (found) {
      await docker(['rm', '-fv', name], deadline);
      if ((await docker(args, deadline)).split('\n').includes(name)) throw new Error('owned Docker container remains after removal');
    }
    if (performance.now() >= until) return;
    if (performance.now() >= deadline) throw new Error('owned Docker container did not settle before cleanup deadline');
    await delay(Math.max(0, Math.min(500, until - performance.now())));
  }
}

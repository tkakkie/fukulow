import { existsSync, readFileSync } from 'node:fs';
import { parseSchedstat } from './p2-proc.ts';

function tasks(cgroup: string, postgresOnly: boolean) {
  const tids = readFileSync(`/sys/fs/cgroup${cgroup}/cgroup.threads`, 'utf8').trim().split(/\s+/);
  return Object.fromEntries(tids.flatMap(tid => {
    try {
      const stat = readFileSync(`/proc/${tid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const comm = stat.slice(stat.indexOf('(') + 1, end);
      if (postgresOnly && comm !== 'postgres') return [];
      const start = stat.slice(end + 2).trim().split(/\s+/)[19];
      if (!/^\d+$/.test(start)) throw new Error('Missing proc task start time');
      const counters = parseSchedstat(readFileSync(`/proc/${tid}/schedstat`, 'utf8'));
      const status = readFileSync(`/proc/${tid}/status`, 'utf8');
      const containerTid = Number(/^NSpid:[ \t]+.*?(\d+)[ \t]*$/m.exec(status)?.[1]) || null;
      return [[`${tid}/${start}`, { tid: Number(tid), containerTid, comm, ...counters }]] as const;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ESRCH') return [];
      throw error;
    }
  }));
}

export function schedSnapshot(groups: { app: string; postgres: string }) {
  const at = new Date().toISOString();
  const app = tasks(groups.app, false), postgres = tasks(groups.postgres, true);
  if (!Object.keys(app).length || !Object.keys(postgres).length)
    throw new Error('P2 schedstat needs readable app and PostgreSQL task counters (CONFIG_SCHED_INFO)');
  const enabled = '/proc/sys/kernel/sched_schedstats';
  return { at, schedSchedstats: existsSync(enabled) ? readFileSync(enabled, 'utf8').trim() : null, app, postgres };
}

export function schedDeltas(before: ReturnType<typeof schedSnapshot>, after: typeof before) {
  const diff = (group: 'app' | 'postgres') => {
    const a = before[group], b = after[group];
    const surviving = Object.keys(b).filter(id => a[id]).map(id => {
      const runtimeNs = b[id].runtimeNs - a[id].runtimeNs;
      const runDelayNs = b[id].runDelayNs - a[id].runDelayNs;
      const slices = b[id].slices - a[id].slices;
      if (runtimeNs < 0 || runDelayNs < 0 || slices < 0) throw new Error(`P2 schedstat ${group} counters went backwards`);
      return { id, hostTid: b[id].tid, containerTid: b[id].containerTid, comm: b[id].comm, runtimeNs, runDelayNs, slices };
    });
    if (!surviving.some(thread => thread.runtimeNs > 0 || thread.slices > 0))
      throw new Error(`P2 schedstat ${group} has no CPU runtime or slice progress among surviving threads`);
    return { exited: Object.keys(a).filter(id => !b[id]), started: Object.keys(b).filter(id => !a[id]), surviving };
  };
  return { app: diff('app'), postgres: diff('postgres') };
}

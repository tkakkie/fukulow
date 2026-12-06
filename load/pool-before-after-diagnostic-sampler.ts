import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { allowedCpus, cpuList } from './harness-core/cpusets.ts';
import { parseCpuStat } from './pool-before-after-diagnostic-linux.ts';
import { parseCpuset, PlacementError } from './pool-before-after-diagnostic-placement.ts';
import { diagnosticWorkloadLabel } from './pool-before-after-diagnostic-plan.ts';

export const samplerName = 'fukulow-519-sampler';
export const pgCounterPeriod = 10;
const samplerParent = 'system.slice';

type SamplerContainer = {name:string;image:string;housekeeping:number[];port:number};

function psqlContainerArgs({name,image,housekeeping,port}: SamplerContainer) {
  return ['run','--rm','-i','--pull','never','--name',name,'--network','host',
    '--label',diagnosticWorkloadLabel,'--cpuset-cpus',cpuList(housekeeping),'--cgroup-parent',samplerParent,
    '--env','LC_ALL=C','--env',`PGAPPNAME=${samplerName}`,'--env','PGPASSWORD','--env','PGCONNECT_TIMEOUT=3',
    '--env','PGOPTIONS=-c statement_timeout=2500 -c pg_stat_statements.track=none',
    '--entrypoint','psql',image,'-XAtq','--no-password','-h','127.0.0.1','-p',String(port),'-U','fukulow','-d','fukulow'];
}

function launchPsql(args: string[], env: NodeJS.ProcessEnv) {
  return spawn('docker',args,{env,stdio:['pipe','pipe','ignore']});
}

export function openPsql(container: SamplerContainer, env: NodeJS.ProcessEnv, launch = launchPsql) {
  const child = launch(psqlContainerArgs(container),{...env,PGPASSWORD:env.LOAD_DB_PASSWORD});
  const lines = createInterface({input:child.stdout});
  let pending: {resolve:(line:string)=>void;reject:(error:Error)=>void;timeout:NodeJS.Timeout;lines:string[]} | undefined;
  let closed = false;
  function fail() {
    closed = true;
    if (!pending) return;
    clearTimeout(pending.timeout);
    pending.reject(new Error('Persistent PostgreSQL sampler disconnected or timed out'));
    pending = undefined;
  }
  const exited = new Promise<void>(resolve => {
    const finish = () => { fail(); resolve(); };
    child.once('close',finish);
    child.on('error',finish);
  });
  child.stdin.on('error',fail);
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      fail();
      // Let psql exit on EOF so Docker can auto-remove it. Bound the wait on the attach process.
      const timeout = setTimeout(() => child.kill('SIGKILL'),1000);
      child.stdin.end();
      try { await exited; }
      finally { clearTimeout(timeout); }
    })();
  }
  lines.on('line',line => {
    if (!pending) return;
    if (line !== 'POOL_SQL_END') {
      pending.lines.push(line);
      return;
    }
    const request = pending;
    pending = undefined;
    clearTimeout(request.timeout);
    if (request.lines.length === 1) request.resolve(request.lines[0]);
    else request.reject(new Error('PostgreSQL sampler expected one response row'));
  });
  return {
    query(sql: string) {
      if (closed || pending) return Promise.reject(new Error('Persistent PostgreSQL sampler is closed or busy'));
      return new Promise<string>((resolve,reject) => {
        const timeout = setTimeout(() => { void close(); },4000);
        pending = {resolve,reject,timeout,lines:[]};
        // psql continues after a SQL error. The marker also frames a zero-row response.
        child.stdin.write(sql.trim().replace(/;$/,'')+';\n\\echo POOL_SQL_END\n');
      });
    },
    close,
  };
}

type Read = (path: string) => Promise<string>;
const readHost: Read = path => readFile(path,'utf8');

export async function samplerBackend(cgroup: string, containerPid: number, read = readHost) {
  if (!Number.isSafeInteger(containerPid) || containerPid <= 0) throw new PlacementError('Invalid sampler backend PID');
  const processes = await read(join(cgroup,'cgroup.procs')).catch(cause => {
    throw new PlacementError('Unable to read PostgreSQL cgroup members',{cause});
  });
  const members = processes.trim().split(/\s+/).map(Number);
  for (const pid of members) {
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const status = await read(`/proc/${pid}/status`).catch(() => '');
    const namespacePids = /^NSpid:[ \t]+([\d \t]+)$/m.exec(status)?.[1].trim().split(/\s+/).map(Number);
    if (namespacePids && namespacePids.length > 1 && namespacePids[0] === pid && namespacePids.at(-1) === containerPid) {
      return {containerPid,hostPid:pid};
    }
  }
  throw new PlacementError('Sampler backend could not be mapped to the local PostgreSQL cgroup');
}

export async function samplerCpu(clientCgroup: string, backendPid: number, read = readHost) {
  const [client,backend] = await Promise.all([
    read(join(clientCgroup,'cpu.stat')),read(`/proc/${backendPid}/schedstat`),
  ]);
  const psqlNs = (parseCpuStat(client).usage_usec ?? NaN)*1000;
  const backendRuntime = backend.trim().split(/\s+/)[0];
  const postgresBackendNs = Number(backendRuntime);
  if (!Number.isSafeInteger(psqlNs) || !/^\d+$/.test(backendRuntime) || !Number.isSafeInteger(postgresBackendNs)) {
    throw new Error('Invalid sampler CPU runtime');
  }
  return {psqlNs,postgresBackendNs};
}

export async function verifySamplerAffinity(cgroup: string, pid: number, expected: number[], read = readHost) {
  try {
    const [membership,status,effective] = await Promise.all([
      read(`/proc/${pid}/cgroup`),read(`/proc/${pid}/status`),read(join(cgroup,'cpuset.cpus.effective')),
    ]);
    if (!membership.split('\n').some(line => line.startsWith(`0::/${samplerParent}/`))) {
      throw new PlacementError(`psql client is not under ${samplerParent}`);
    }
    const actual = allowedCpus(status);
    if (cpuList(actual) !== cpuList(expected) || cpuList(parseCpuset(effective)) !== cpuList(expected)) {
      throw new PlacementError('psql client does not have the housekeeping affinity');
    }
    return actual;
  } catch (cause) {
    if (cause instanceof PlacementError) throw cause;
    throw new PlacementError('Unable to read psql client placement',{cause});
  }
}

type Cpu = Awaited<ReturnType<typeof samplerCpu>>;
type TickResult<T> = {status:'sample';sample:T} | {status:'pending'|'failed'};
type Tick = {at:number;tick:number;scheduledAt:number};
type Cost = {startedAt:number;finishedAt:number;durationMs:number;cpuNs:Cpu|null};
export function samplerTicks<T>(query: (heavy: boolean) => Promise<T>, cpu: () => Promise<Cpu>,
  now = () => performance.now()) {
  const rows: ((Tick & Cost & {heavy:boolean;sample:T}) |
    (Tick & Partial<Cost> & {miss:'pending'|'query failed'|'timer delayed'}))[] = [];
  let pending: Promise<TickResult<T>> | undefined;

  return {
    rows,
    missedTimer(info: Tick) {
      rows.push({...info,miss:'timer delayed'});
    },
    tick(info: Tick): Promise<TickResult<T>> {
      if (pending) {
        rows.push({...info,miss:'pending'});
        return Promise.resolve({status:'pending'});
      }
      const heavy = info.tick%pgCounterPeriod === 0;
      pending = (async (): Promise<TickResult<T>> => {
        const before = await cpu().catch(() => null);
        const startedAt = Date.now();
        const start = now();
        const result = await query(heavy).then(sample => ({status:'sample',sample} as const),
          () => ({status:'failed'} as const));
        const durationMs = now()-start;
        const finishedAt = Date.now();
        const after = await cpu().catch(() => null);
        const cpuNs = before && after && after.psqlNs >= before.psqlNs && after.postgresBackendNs >= before.postgresBackendNs
          ? {psqlNs:after.psqlNs-before.psqlNs,postgresBackendNs:after.postgresBackendNs-before.postgresBackendNs} : null;
        const row = {...info,startedAt,finishedAt,durationMs,cpuNs};
        if (result.status === 'failed') {
          rows.push({...row,miss:'query failed'});
          return result;
        }
        rows.push({...row,heavy,sample:result.sample});
        return result;
      })().finally(() => { pending = undefined; });
      return pending;
    },
    drain: () => pending,
  };
}

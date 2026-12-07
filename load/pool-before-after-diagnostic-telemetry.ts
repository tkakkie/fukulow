import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { missingPlacement, placementProblems, PlacementError, type PlacementPlan } from './pool-before-after-diagnostic-placement.ts';
import { linuxSampler, unavailable } from './pool-before-after-diagnostic-linux.ts';
import { parseAppLog, parseProbeLogs, parseRequestTimings, refusalSummary, summarizeAppLogs, type AppLog } from './pool-before-after-diagnostic-logs.ts';
import { detailedStatementDeltas, parsePgSample, pgDeltas, pgIdentityQuery, pgSampleQuery, statementsQuery, statementDeltas } from './pool-before-after-diagnostic-pg.ts';
import { openPsql, pgCounterPeriod, samplerBackend, samplerCpu, samplerName, samplerTicks, verifySamplerAffinity } from './pool-before-after-diagnostic-sampler.ts';
import { summarizeStages } from './pool-before-after-diagnostic-coverage.ts';
import { rawStageLines, stageRefusalIntervals, stageTelemetry, unmeasuredStages, type AdmissionStageFailures } from './pool-before-after-stage-telemetry.ts';
import type { Arm } from './pool-before-after-summary.ts';
import type { RefusalsPerSecond } from './pool-before-after-refusal-metrics.ts';

const exec = promisify(execFile);
function peaks(samples: Record<string,number>[]) {
  const max: Record<string,number> = {};
  for (const sample of samples) for (const [name,value] of Object.entries(sample)) {
    max[name] = Math.max(max[name] ?? 0,value);
  }
  return max;
}

export function diagnosticTelemetry(dir: string, arm: Arm, env: NodeJS.ProcessEnv, expected: PlacementPlan,
  stageBuild?: string | false, aMixed = false) {
  const pgStatementsQuery = statementsQuery(aMixed);
  const failures = new Map<string,{source:string;reason:string;count:number;firstAt:number;lastAt:number}>();
  function fail(source: string, reason: string) {
    const key = `${source}: ${reason}`;
    const at = Date.now();
    const previous = failures.get(key);
    failures.set(key,{source,reason,count:(previous?.count ?? 0)+1,firstAt:previous?.firstAt ?? at,lastAt:at});
  }
  function write(file: string, data: unknown, jsonl = false) {
    try {
      const content = jsonl ? (data as unknown[]).map(row => JSON.stringify(row)+'\n').join('') : JSON.stringify(data,null,2)+'\n';
      writeFileSync(join(dir,file),content);
      return true;
    } catch { fail(file,'Could not write telemetry artifact'); return false; }
  }
  const docker = async (...args:string[]) => (await exec('docker',args,{env,timeout:5000})).stdout.trim();
  let linux: ReturnType<typeof linuxSampler> | undefined;
  let dockerPlacement: unknown = unavailable;
  let cpuTopology: unknown = unavailable;
  const hostSamples: Awaited<ReturnType<ReturnType<typeof linuxSampler>['sample']>>[] = [];
  let pendingHost: Promise<void> | undefined;
  let psql: ReturnType<typeof openPsql> | undefined;
  let pg: ReturnType<typeof samplerTicks<ReturnType<typeof parsePgSample>>> | undefined;
  let observer: {containerPid:number;hostPid:number;clientPid:number;clientCgroup:string;applicationName:string;clientAllowedCpus:number[]} | undefined;
  let baseline: {at:number;snapshot:Parameters<typeof statementDeltas>[0]} | undefined;
  let liveEndPlacement: ReturnType<typeof capturePlacement> | undefined;
  const startProblems: string[] = [];
  async function capturePlacement(app?:string, db?:string, generator?:string) {
    if (!linux) return missingPlacement('Linux sampler did not start');
    try { return await linux.finishPlacement({app,db,generator}); }
    catch {
      fail('Linux placement','Could not capture end placement');
      return missingPlacement('Could not capture end placement');
    }
  }
  function verifyStart(roles: ('app'|'db'|'generator')[]) {
    const start = linux?.startPlacement();
    if (!start) throw new PlacementError('Linux placement sampler did not start');
    const containers = Object.fromEntries(roles.map(role => [role,start.containers[role] ?? missingPlacement('No start snapshot')]));
    startProblems.push(...placementProblems(expected,start.host,containers));
    try {
      writeFileSync(join(dir,'placement-start.json'),JSON.stringify({expected,...start,problems:startProblems},null,2)+'\n');
    } catch { throw new PlacementError('Could not write start placement readback'); }
    if (startProblems.length) throw new PlacementError(startProblems.join('; '));
  }

  return {
    async prepare(app:string, db:string) {
      linux = linuxSampler(docker,fail);
      try {
        const topology = async () => {
          try {
            const {stdout} = await exec('lscpu',['--json','--extended=CPU,CORE,SOCKET,NODE,ONLINE'],
              {env:{...env,LC_ALL:'C'},timeout:5000});
            cpuTopology = JSON.parse(stdout);
          } catch { fail('CPU topology','Could not read lscpu topology'); }
        };
        [dockerPlacement] = await Promise.all([
          linux.initialize(),topology(),linux.captureHostStart(),linux.discover('app',app),linux.discover('db',db),
        ]);
      } catch { fail('Linux sampler','Could not initialize host telemetry'); }
      verifyStart(['app','db']);
    },
    async verifyGenerator(app: string, db: string, generator: string, check: () => void) {
      const deadline = performance.now()+15_000;
      while (performance.now()<deadline) {
        check();
        const pid = await docker('inspect','--format','{{.State.Pid}}',generator).catch(() => '0');
        if (Number(pid)>0) {
          await Promise.all([linux?.discover('app',app,true),linux?.discover('db',db,true),
            linux?.discover('generator',generator),linux?.captureHostStart()]);
          verifyStart(['app','db','generator']);
          return;
        }
        await delay(100);
      }
      throw new PlacementError('Generator did not reach the placement gate');
    },
    async preparePostgres(name: string, connection: ReturnType<typeof openPsql>, statementsEnabled: boolean) {
      psql = connection;
      const dbCgroup = linux?.dbCgroup();
      if (typeof dbCgroup !== 'string') throw new PlacementError('Missing verified PostgreSQL cgroup');
      const {pid,applicationName} = JSON.parse(await connection.query(pgIdentityQuery));
      if (applicationName !== samplerName) throw new Error('Invalid PostgreSQL sampler identity');
      const client = await linux?.inspect('PostgreSQL sampler',name);
      if (!client || !('placement' in client) || typeof client.cgroup !== 'string') {
        throw new PlacementError('Missing verified psql client cgroup');
      }
      const {placement:{pid:clientPid},cgroup:clientCgroup} = client;
      const backend = await samplerBackend(dbCgroup,pid);
      const clientAllowedCpus = await verifySamplerAffinity(clientCgroup,clientPid,expected.housekeeping);
      observer = {...backend,clientPid,clientCgroup,applicationName,clientAllowedCpus};
      const cpu = () => samplerCpu(clientCgroup,backend.hostPid);
      await cpu();
      await connection.query(pgSampleQuery(true)).then(raw => parsePgSample(raw,true));
      pg = samplerTicks(heavy => connection.query(pgSampleQuery(heavy)).then(raw => parsePgSample(raw,heavy)),cpu);
      if (statementsEnabled) {
        try { baseline = {at:Date.now(),snapshot:JSON.parse(await connection.query(pgStatementsQuery))}; }
        catch { fail('pg_stat_statements','Baseline snapshot failed'); }
      } else fail('pg_stat_statements','Could not install extension in the disposable database');
    },
    appPid() { return linux?.appPid(); },
    samplePostgres(at: number, tick: number, scheduledAt: number) {
      return pg!.tick({at,tick,scheduledAt});
    },
    missPostgres(at: number, tick: number, scheduledAt: number) {
      pg!.missedTimer({at,tick,scheduledAt});
    },
    sample(at:number, app:string, db:string, generator:string) {
      if (pendingHost) fail('Linux sampler','Previous host sample still pending');
      else if (linux) pendingHost = linux.sample(at,{app,db,generator}).then(row => {
        hostSamples.push(row);
      }).catch(() => fail('Linux sampler','Could not sample host metrics')).finally(() => { pendingHost = undefined; });
    },
    captureEndPlacement(app:string, db:string, generator?:string) {
      return liveEndPlacement ??= capturePlacement(app,db,generator);
    },
    async finish(input: {app?:string;db?:string;generator?:string;stderr:string;stdout:string;launchAt?:number;
      endAt?:number;workloadEndAt?:number;startAt?:number;stepSeconds:number;duration:number;probe:'reader'|'dedicated';earlyStop:boolean;
      refusalsPerSecond?:RefusalsPerSecond}) {
      await Promise.all([pendingHost,pg?.drain()]);
      const {app,db,generator,stderr,stdout,launchAt,endAt,workloadEndAt,startAt,stepSeconds,duration,probe} = input;
      let stages = summarizeStages(arm);
      let stageHooks: Omit<ReturnType<typeof stageTelemetry> & {status:'valid'},'perSecond'> |
        {status:'invalid';reason:string} | undefined;
      const stageControl = stageBuild === false;
      if (stageBuild !== undefined) stageHooks = {status:'invalid',reason:stageControl
        ? 'Control app logs could not be checked for stage snapshots' : 'Stage snapshots could not be collected'};
      const controlRejection = {status:'invalid',reason:'Unexpected stage telemetry in unhooked control'} as const;
      let refusalEvents: AppLog[] | undefined;
      let admissionStageFailures: AdmissionStageFailures | undefined;
      const appLogs = async () => {
        if (!app || (!launchAt && stageBuild === undefined)) {
          fail('App logs','Generator did not start on an available stack');
          return unavailable;
        }
        // Include a pre-run pool snapshot as a delta baseline. Never write raw Docker output.
        try {
          const sinceMs = launchAt === undefined ? undefined : launchAt-2500;
          // Admission reason counters are emitted every 60 seconds, so their baseline may precede the stage window.
          const since = aMixed || stageControl || sinceMs === undefined ? [] : ['--since',new Date(sinceMs).toISOString()];
          const log = await exec('docker',['logs','--timestamps',...since,app],
            {env,timeout:15000,maxBuffer:64*1024*1024});
          if (stageControl) {
            stageHooks = rawStageLines(log.stdout+'\n'+log.stderr).length ? controlRejection : undefined;
          } else if (stageBuild) {
            let raw = rawStageLines(log.stdout+'\n'+log.stderr);
            if (aMixed && sinceMs !== undefined) raw = raw.filter(line => {
              const at = Date.parse(line.slice(0,line.indexOf(' ')));
              return !Number.isFinite(at) || at>=sinceMs;
            });
            try {
              writeFileSync(join(dir,'stage-snapshots.log'),raw.length ? raw.join('\n')+'\n' : '');
              const summary = stageTelemetry(raw,arm,stageBuild,startAt,workloadEndAt ?? endAt);
              if (summary.status==='valid') {
                const {perSecond,...cell} = summary;
                if (aMixed) admissionStageFailures = stageRefusalIntervals(perSecond);
                stageHooks = write('stages-per-second.jsonl',perSecond,true)
                  ? cell : {status:'invalid',reason:'Could not save per-second stage summaries'};
              } else stageHooks = summary;
            } catch {
              stageHooks = {status:'invalid',reason:'Could not save raw stage snapshots'};
            }
          }
          const parsed = (log.stdout+'\n'+log.stderr).split('\n').flatMap(line => parseAppLog(line,arm) ?? []).sort((a,b) => a.at-b.at);
          if (aMixed) refusalEvents = parsed;
          const events = (aMixed || stageControl) && sinceMs !== undefined ? parsed.filter(row => row.at>=sinceMs) : parsed;
          write('app-events.jsonl',events,true);
          const {poolSamples,timeoutTimes,eventCounts} = summarizeAppLogs(events);
          write('pool-per-second.jsonl',poolSamples,true);
          const windowStart = startAt ?? launchAt ?? Date.now();
          const windowEnd = workloadEndAt ?? endAt ?? Date.now();
          stages = summarizeStages(arm,events,windowStart,windowEnd);
          const inWindow = timeoutTimes.filter(at => at>=windowStart && at<=windowEnd);
          const pools = Object.fromEntries([...new Set(poolSamples.map(row => row.pool))].map(pool => {
            const rows = poolSamples.filter(row => row.pool===pool && row.at>=windowStart && row.at<=windowEnd);
            const peaksByField = peaks(rows.map(row => Object.fromEntries(Object.entries(row).filter(([key,value]) =>
              ['in_use','waiting','checkout_in_use_peak','acquire_in_flight_peak'].includes(key) && typeof value==='number')) as Record<string,number>));
            const knownTimeouts = rows.flatMap(row => row.acquire_timeouts===null ? [] : [row.acquire_timeouts]);
            return [pool,{samples:rows.length,peaks:peaksByField,acquireTimeouts:knownTimeouts.length
              ? knownTimeouts.reduce((sum,count) => sum+count,0) : null}];
          }));
          if (arm === 'A' && !input.earlyStop) for (const pool of ['general','send_preflight','send_admitted']) {
            const count = pools[pool]?.samples ?? 0;
            if (count < duration-3) fail(`pool_stats ${pool}`,`Only ${count} samples in the generator window`);
          }
          return {eventCounts,poolStats:arm==='B' ? unavailable : {samples:poolSamples.length,pools},
            poolAcquireTimeouts:{total:inWindow.length,load:inWindow.filter(at => at<windowStart+stepSeconds*1000).length,
              afterGeneratorExit:timeoutTimes.filter(at => at>(endAt ?? windowEnd)).length,windowStart,windowEnd,
              note:'Observed log events by emission time. Includes background work and has no per-request attribution.'}};
        } catch (error) {
          if (stageBuild !== undefined) {
            const partial = error as {stdout?:string;stderr?:string};
            const raw = rawStageLines((partial.stdout ?? '')+'\n'+(partial.stderr ?? ''));
            if (stageControl && raw.length) {
              stageHooks = controlRejection;
            } else if (raw.length) {
              try { writeFileSync(join(dir,'stage-snapshots.log'),raw.join('\n')+'\n'); }
              catch { fail('stage-snapshots.log','Could not save partial stage snapshots'); }
            }
          }
          fail('App logs','Could not collect or parse timestamped Docker app logs');
          return unavailable;
        }
      };
      const statements = async () => {
        if (!psql || !baseline || launchAt === undefined) return {status:unavailable,reason:'Missing sampler or pre-load statement snapshot'};
        try {
          const end = {at:Date.now(),snapshot:JSON.parse(await psql.query(pgStatementsQuery))};
          return {status:'available',startAt:baseline.at,endAt:end.at,
            deltas:statementDeltas(baseline.snapshot,end.snapshot),
            ...(aMixed ? detailedStatementDeltas(baseline.snapshot,end.snapshot) : {}),
            scope:aMixed
              ? 'App role, top-level completed statement execution, including both Organizations. Ranked by execution time delta (wall time). Query text is a capped, redacted prefix where available.'
              : 'App role, top-level matching statements only; completed statement execution, including other-Organization Channel-list reads.'};
        } catch {
          fail('pg_stat_statements','End snapshot or delta unavailable');
          return {status:unavailable,reason:'Extension query failed, statistics reset or entries evicted'};
        }
      };
      const [logs,pgStatStatements,effectivePlacement] = await Promise.all([
        appLogs(),statements(),liveEndPlacement ?? capturePlacement(app,db,generator),
      ]);
      if (stageHooks?.status==='invalid') fail('Stage hooks',stageHooks.reason);
      const endProblems = launchAt === undefined ? [] : 'containers' in effectivePlacement
        ? placementProblems(expected,effectivePlacement.host.end,Object.fromEntries(
          Object.entries(effectivePlacement.containers).map(([role,row]) => [role,row.end])))
        : ['End placement unavailable'];
      if (launchAt !== undefined && 'containers' in effectivePlacement) {
        for (const [role,{start,end}] of Object.entries(effectivePlacement.containers)) {
          if ('container' in start && 'pid' in start.container && 'container' in end && 'pid' in end.container &&
              (start.container.pid !== end.container.pid || start.container.id !== end.container.id)) {
            endProblems.push(`${role}: container identity changed during the cell`);
          }
        }
      }
      const placement = {expected,docker:dockerPlacement,cpuTopology,startProblems,endProblems,
        endSource:liveEndPlacement ? 'Generator workload completion' : 'Cell finalization',
        ...effectivePlacement};
      write('placement.json',placement);
      write('host-per-second.jsonl',hostSamples,true);
      let previousHeavy: ReturnType<typeof parsePgSample> | undefined;
      let previousHeavyAt: number | undefined;
      const rows = pg?.rows ?? [];
      const postgres = rows.flatMap(row => 'sample' in row ? [row] : []);
      const ticks = rows.sort((a,b) => a.tick-b.tick).map(row => {
        if ('miss' in row) {
          fail('PostgreSQL sampler',row.miss);
          return row;
        }
        if (row.cpuNs === null) fail('PostgreSQL sampler','Sampler CPU runtime unavailable');
        if (!row.heavy) return row;
        const deltas = pgDeltas(row.sample,previousHeavy);
        const counterElapsedMs = previousHeavyAt === undefined ? null : row.at-previousHeavyAt;
        previousHeavy = row.sample;
        previousHeavyAt = row.at;
        return {...row,deltas,counterElapsedMs};
      });
      write('postgres-per-second.jsonl',ticks,true);
      const requestTimings = parseRequestTimings(stderr+'\n'+stdout);
      write('generator-request-timings.jsonl',requestTimings,true);
      const {samples:probeSamples,malformed} = parseProbeLogs(stderr+'\n'+stdout);
      const missing = duration-new Set(probeSamples.filter(row => row.second<duration).map(row => row.second)).size;
      if (launchAt && !input.earlyStop && (missing || malformed || probeSamples.length!==duration)) {
        fail('Generator dispatch probe',`Expected ${duration} unique ticks; missing ${missing}, read ${probeSamples.length}, malformed ${malformed}`);
      }
      write('generator-probe.jsonl',probeSamples,true);
      if (launchAt && !hostSamples.length) fail('Linux sampler','No sample collected');
      if (launchAt && !postgres.length) fail('PostgreSQL sampler','No sample collected');
      const lags = probeSamples.map(row => row.dispatchLagMs);
      const refusals = aMixed ? refusalSummary(input.refusalsPerSecond,refusalEvents,startAt ?? launchAt,
        workloadEndAt ?? endAt,admissionStageFailures) : undefined;
      const summary = {
        appLogs:logs,stages:stageHooks ? ('stages' in stageHooks ? stageHooks.stages : unmeasuredStages(arm)) : stages,
        ...(refusals ? {refusals} : {}),
        ...(stageHooks ? {stageHooks:'reason' in stageHooks ? stageHooks : {
          status:stageHooks.status,coveredFromMs:stageHooks.coveredFromMs,coveredThroughMs:stageHooks.coveredThroughMs,
          preWindowMs:stageHooks.preWindowMs,unsampledTailMs:stageHooks.unsampledTailMs,
          maxSampleGapMs:stageHooks.maxSampleGapMs,lateSamples:stageHooks.lateSamples,
        }} : {}),
        linuxSamples:hostSamples.length,postgresSamples:postgres.length,pgStatStatements,
        postgresSampler:{observer,counterPeriodTicks:pgCounterPeriod,successes:postgres.length,
          misses:ticks.length-postgres.length,pendingMisses:ticks.filter(row => 'miss' in row && row.miss==='pending').length,
          note:'Query wall time covers the psql round trip. Client CPU comes from container cpu.stat and backend CPU from schedstat.'},
        requestTimingSamples:requestTimings.length,
        postgresPeaks:{state:peaks(postgres.map(row => row.sample.state)),wait:peaks(postgres.map(row => row.sample.wait))},
        postgresScope:'Activity covers the app role and excludes the sampler backend. Transaction and active-query ages are point-in-time, length-biased observations, with only the current or last statement labeled. Database counters include sampler transactions. WAL, checkpointer and bgwriter counters are cluster-wide.',
        walTiming:postgres.some(row => row.sample.counters.wal_io?.counters.wal_sync_time!=null)
          ? 'pg_stat_io WAL fsync_time' : unavailable,
        placement,
        generatorProbe:{source:probe,samples:probeSamples.length,missing,malformed,
          meanDispatchLagMs:lags.length ? lags.reduce((sum,lag) => sum+lag,0)/lags.length : null,
          peakDispatchLagMs:lags.length ? Math.max(...lags) : null,
          peakActiveVUs:probeSamples.length ? Math.max(...probeSamples.map(row => row.activeVUs)) : null,
          activeVUsPerLane:unavailable,
          note:'k6/execution exposes instance-wide active VUs. Dispatch lag uses the scenario start and iteration ordinal; dropped ticks are not assigned ordinals.'},
        failures:[...failures.values()],
      };
      write('telemetry-summary.json',summary);
      return {...summary,failures:[...failures.values()]};
    },
  };
}

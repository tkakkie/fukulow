import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { missingPlacement } from './pool-before-after-diagnostic-placement.ts';
import { linuxSampler, unavailable } from './pool-before-after-diagnostic-linux.ts';
import { parseAppLog, parseProbeLogs, summarizeAppLogs } from './pool-before-after-diagnostic-logs.ts';
import { parsePgSample, pgDeltas, pgSampleQuery, pgStatementsInstalledQuery, pgStatementsQuery } from './pool-before-after-diagnostic-pg.ts';
import { summarizeStages } from './pool-before-after-diagnostic-coverage.ts';
import type { Arm } from './pool-before-after-summary.ts';

const exec = promisify(execFile);
function peaks(samples: Record<string,number>[]) {
  const max: Record<string,number> = {};
  for (const sample of samples) for (const [name,value] of Object.entries(sample)) {
    max[name] = Math.max(max[name] ?? 0,value);
  }
  return max;
}

export function diagnosticTelemetry(dir: string, arm: Arm, env: NodeJS.ProcessEnv) {
  const failures = new Map<string,{source:string;reason:string;count:number;firstAt:number;lastAt:number}>();
  // The generator container appears a moment after launch; misses in that window are expected.
  let generatorGraceUntil: number | undefined;
  let generatorStartupMisses = 0;
  function fail(source: string, reason: string) {
    if (/^generator\b/i.test(source) && generatorGraceUntil !== undefined && Date.now() < generatorGraceUntil) {
      generatorStartupMisses++;
      return;
    }
    const key = `${source}: ${reason}`;
    const at = Date.now();
    const previous = failures.get(key);
    failures.set(key,{source,reason,count:(previous?.count ?? 0)+1,firstAt:previous?.firstAt ?? at,lastAt:at});
  }
  function write(file: string, data: unknown, jsonl = false) {
    try {
      const content = jsonl ? (data as unknown[]).map(row => JSON.stringify(row)+'\n').join('') : JSON.stringify(data,null,2)+'\n';
      writeFileSync(join(dir,file),content);
    } catch { fail(file,'Could not write telemetry artifact'); }
  }
  const docker = async (...args:string[]) => (await exec('docker',args,{env,timeout:5000})).stdout.trim();
  const sql = (db:string, query:string) => docker('exec',db,'psql','-X','-q','-v','ON_ERROR_STOP=1',
    '-U','fukulow','-d','fukulow','-Atc',query);
  let linux: ReturnType<typeof linuxSampler> | undefined;
  let dockerPlacement: unknown = unavailable;
  let cpuTopology: unknown = unavailable;
  const hostSamples: Awaited<ReturnType<ReturnType<typeof linuxSampler>['sample']>>[] = [];
  const postgres: {at:number;elapsedMs:number|null;sample:ReturnType<typeof parsePgSample>;deltas:ReturnType<typeof pgDeltas>}[] = [];
  let pendingHost: Promise<void> | undefined;
  let pendingPg: Promise<void> | undefined;
  let liveEndPlacement: ReturnType<typeof capturePlacement> | undefined;
  async function capturePlacement(app?:string, db?:string, generator?:string) {
    if (!linux) return missingPlacement('Linux sampler did not start');
    try { return await linux.finishPlacement({app,db,generator}); }
    catch {
      fail('Linux placement','Could not capture end placement');
      return missingPlacement('Could not capture end placement');
    }
  }

  return {
    async prepare(app:string, db:string) {
      try {
        linux = linuxSampler(docker,fail);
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
    },
    sample(at:number, app:string, db:string, generator:string) {
      generatorGraceUntil ??= at+3000;
      if (pendingHost) fail('Linux sampler','Previous host sample still pending');
      else if (linux) pendingHost = linux.sample(at,{app,db,generator}).then(row => {
        hostSamples.push(row);
      }).catch(() => fail('Linux sampler','Could not sample host metrics')).finally(() => { pendingHost = undefined; });
      if (pendingPg) fail('PostgreSQL sampler','Previous PostgreSQL sample still pending');
      else pendingPg = sql(db,pgSampleQuery).then(raw => {
        const sample = parsePgSample(raw);
        const previous = postgres.at(-1);
        postgres.push({at,elapsedMs:previous ? at-previous.at : null,sample,deltas:pgDeltas(sample,previous?.sample)});
      }).catch(() => fail('PostgreSQL sampler','psql query or sample parsing failed')).finally(() => { pendingPg = undefined; });
    },
    captureEndPlacement(app:string, db:string, generator?:string) {
      liveEndPlacement ??= capturePlacement(app,db,generator);
    },
    async finish(input: {app?:string;db?:string;generator?:string;stderr:string;stdout:string;launchAt?:number;
      endAt?:number;workloadEndAt?:number;startAt?:number;stepSeconds:number;duration:number;probe:'reader'|'dedicated'}) {
      await Promise.all([pendingHost,pendingPg]);
      const {app,db,generator,stderr,stdout,launchAt,endAt,workloadEndAt,startAt,stepSeconds,duration,probe} = input;
      let stages = summarizeStages(arm);
      const appLogs = async () => {
        if (!app || !launchAt) {
          fail('App logs','Generator did not start on an available stack');
          return unavailable;
        }
        // Include a pre-run pool snapshot as a delta baseline. Never write raw Docker output.
        try {
          const log = await exec('docker',['logs','--timestamps','--since',new Date(launchAt-2500).toISOString(),app],
            {env,timeout:15000,maxBuffer:64*1024*1024});
          const events = (log.stdout+'\n'+log.stderr).split('\n').flatMap(line => parseAppLog(line,arm) ?? [])
            .sort((a,b) => a.at-b.at);
          write('app-events.jsonl',events,true);
          const {poolSamples,timeoutTimes,eventCounts} = summarizeAppLogs(events);
          write('pool-per-second.jsonl',poolSamples,true);
          const windowStart = startAt ?? launchAt;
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
          if (arm === 'A') for (const pool of ['general','send_preflight','send_admitted']) {
            const count = pools[pool]?.samples ?? 0;
            if (count < duration-3) fail(`pool_stats ${pool}`,`Only ${count} samples in the generator window`);
          }
          return {eventCounts,poolStats:arm==='B' ? unavailable : {samples:poolSamples.length,pools},
            poolAcquireTimeouts:{total:inWindow.length,load:inWindow.filter(at => at<windowStart+stepSeconds*1000).length,
              afterGeneratorExit:timeoutTimes.filter(at => at>(endAt ?? windowEnd)).length,windowStart,windowEnd,
              note:'Observed log events by emission time. Includes background work and has no per-request attribution.'}};
        } catch {
          fail('App logs','Could not collect or parse timestamped Docker app logs');
          return unavailable;
        }
      };
      const statements = async () => {
        if (!db || !launchAt) return {status:unavailable,reason:'Generator did not start on an available stack'};
        try {
          const installed = await sql(db,pgStatementsInstalledQuery);
          if (installed === 'f') return {status:unavailable,reason:'Extension is not installed in this database'};
          if (installed !== 't') throw new Error('Invalid extension check');
          return {status:'available',totals:JSON.parse(await sql(db,pgStatementsQuery))};
        } catch {
          fail('pg_stat_statements','Could not check or read extension');
          return {status:unavailable,reason:'Extension query failed'};
        }
      };
      const [logs,pgStatStatements,effectivePlacement] = await Promise.all([
        appLogs(),statements(),liveEndPlacement ?? capturePlacement(app,db,generator),
      ]);
      const placement = {docker:dockerPlacement,cpuTopology,
        endSource:liveEndPlacement ? 'Generator workload completion' : 'Cell finalization',
        ...effectivePlacement};
      write('placement.json',placement);
      write('host-per-second.jsonl',hostSamples,true);
      write('postgres-per-second.jsonl',postgres,true);
      const {samples:probeSamples,malformed} = parseProbeLogs(stderr+'\n'+stdout);
      const missing = duration-new Set(probeSamples.filter(row => row.second<duration).map(row => row.second)).size;
      if (missing || malformed || probeSamples.length!==duration) {
        fail('Generator dispatch probe',`Expected ${duration} unique ticks; missing ${missing}, read ${probeSamples.length}, malformed ${malformed}`);
      }
      write('generator-probe.jsonl',probeSamples,true);
      if (launchAt && !hostSamples.length) fail('Linux sampler','No sample collected');
      if (launchAt && !postgres.length) fail('PostgreSQL sampler','No sample collected');
      const lags = probeSamples.map(row => row.dispatchLagMs);
      const summary = {
        appLogs:logs,stages,generatorStartupMisses,linuxSamples:hostSamples.length,postgresSamples:postgres.length,pgStatStatements,
        postgresPeaks:{state:peaks(postgres.map(row => row.sample.state)),wait:peaks(postgres.map(row => row.sample.wait))},
        postgresScope:'Activity covers the app role. Database counters include sampler transactions. WAL, checkpointer and bgwriter counters are cluster-wide.',
        walTiming:postgres.some(row => row.sample.counters.wal_io.counters.wal_sync_time!=null)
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

import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { PlacementError } from './pool-before-after-diagnostic-placement.ts';
import { openPsql, samplerBackend, samplerCpu, samplerTicks, verifySamplerAffinity } from './pool-before-after-diagnostic-sampler.ts';

const tick = (index: number) => ({at:1005+index*1000,tick:index,scheduledAt:1000+index*1000});
const container = {name:'cell-psql',image:`postgres:18.6@sha256:${'a'.repeat(64)}`,housekeeping:[0,7,8,15],port:1234};

test('launches one labeled client from the pinned image with loopback and housekeeping placement', async t => {
  const env = {LOAD_DB_PASSWORD:'test-password',DOCKER_CONTEXT:'test-context'};
  const client = openPsql(container,env,(args,childEnv) => {
    assert.deepEqual(args,[
      'run','--rm','-i','--pull','never','--name','cell-psql','--network','host',
      '--label','io.fukulow.load=519-pool','--cpuset-cpus','0,7,8,15','--cgroup-parent','system.slice',
      '--env','LC_ALL=C','--env','PGAPPNAME=fukulow-519-sampler','--env','PGPASSWORD','--env','PGCONNECT_TIMEOUT=3',
      '--env','PGOPTIONS=-c statement_timeout=2500 -c pg_stat_statements.track=none',
      '--entrypoint','psql',container.image,'-XAtq','--no-password','-h','127.0.0.1','-p','1234','-U','fukulow','-d','fukulow',
    ]);
    assert.deepEqual(childEnv,{...env,PGPASSWORD:'test-password'});
    return spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','pipe','ignore']});
  });
  t.after(() => client.close());
  const pending = client.query('SELECT pending');
  const rejected = assert.rejects(pending,/disconnected or timed out/);
  const closed = client.close();
  assert.equal(client.close(),closed);
  await rejected;
  await closed;
});

test('frames successive queries on one client and continues after a SQL error', async t => {
  const fake = String.raw`
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      if (line === '\\echo POOL_SQL_END') {
        process.stdout.write('POOL_SQL_');
        process.stdout.write('END\n');
      }
      if (line.startsWith('SELECT ok')) console.log('{"ok":true}');
    });`;
  const client = openPsql(container,{},() => spawn(process.execPath,['-e',fake],{stdio:['pipe','pipe','ignore']}));
  t.after(() => client.close());
  const first = client.query('SELECT ok');
  await assert.rejects(client.query('SELECT overlap'),/closed or busy/);
  assert.deepEqual(JSON.parse(await first),{ok:true});
  await assert.rejects(client.query('SELECT failed'),/expected one response row/);
  assert.deepEqual(JSON.parse(await client.query('SELECT ok')),{ok:true});
});

test('a client that exits during setup rejects pending queries and can still be closed', async () => {
  const client = openPsql(container,{},() =>
    spawn(process.execPath,['-e','process.exit(125)'],{stdio:['pipe','pipe','ignore']}));
  await assert.rejects(client.query('SELECT setup'),/disconnected or timed out/);
  await assert.rejects(client.query('SELECT next'),/closed or busy/);
  await client.close();
});

test('a spawn error rejects pending queries and allows close without a close event', {timeout: 2000}, async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stdio: [PassThrough,PassThrough,null,undefined,undefined] = [stdin,stdout,null,undefined,undefined];
  const child = Object.assign(new ChildProcess(),{stdin,stdout,stderr:null,stdio});
  const client = openPsql(container,{},() => child);
  const rejected = assert.rejects(client.query('SELECT setup'),/disconnected or timed out/);
  child.emit('error',new Error('spawn failed'));
  await rejected;
  await client.close();
});

test('a busy tick produces a miss without queueing a second query', async () => {
  let calls = 0;
  let now = 0;
  let reply!: (value:string) => void;
  const response = new Promise<string>(resolve => { reply = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let reads = 0;
  const sampler = samplerTicks(heavy => {
    calls++;
    assert.equal(heavy,true);
    markStarted();
    return response;
  },async () => ({psqlNs:10+reads,postgresBackendNs:100+reads++*20}),() => now);
  const first = sampler.tick(tick(0));
  await started;
  assert.equal(calls,1);
  assert.deepEqual(await sampler.tick(tick(1)),{status:'pending'});
  assert.equal(calls,1);
  sampler.missedTimer(tick(2));
  now = 1300;
  reply('reply');
  assert.deepEqual(await first,{status:'sample',sample:'reply'});
  assert.equal(sampler.drain(),undefined);
  const [busy,delayed,completed] = sampler.rows;
  assert.deepEqual(busy,{...tick(1),miss:'pending'});
  assert.deepEqual(delayed,{...tick(2),miss:'timer delayed'});
  assert.equal(completed.durationMs,1300);
  assert.deepEqual(completed.cpuNs,{psqlNs:1,postgresBackendNs:20});
});

test('records failed queries, unreadable CPU and the tenth-tick counter cadence', async () => {
  const cadence: boolean[] = [];
  const sampler = samplerTicks(async heavy => {
    cadence.push(heavy);
    if (cadence.length === 2) throw new Error('query failed');
    return true;
  },async () => { throw new Error('unreadable'); });
  for (const index of [0,1,9,10]) await sampler.tick(tick(index));
  assert.deepEqual(cadence,[true,false,false,true]);
  assert.equal(sampler.rows[0].cpuNs,null);
  const failed = sampler.rows[1];
  assert.ok('miss' in failed);
  assert.equal(failed.miss,'query failed');
  assert.equal(typeof failed.durationMs,'number');
});

test('maps the backend PID within the database cgroup and confirms the psql pin', async () => {
  const files: Record<string,string> = {
    '/cg/cgroup.procs':'11\n12\n13\n','/proc/11/status':'NSpid:\t11\t1\n','/proc/13/status':'NSpid:\t13\t52\n',
    '/proc/100/status':'Cpus_allowed_list:\t0,7-8,15',
    '/proc/100/cgroup':'0::/system.slice/docker-client.scope\n',
    '/client/cpuset.cpus.effective':'0,7-8,15\n',
    '/client/cpu.stat':'usage_usec 30\nuser_usec 20\nsystem_usec 10\n','/proc/13/schedstat':'120000 80 2',
  };
  const read = async (path:string) => {
    if (!(path in files)) throw new Error('Missing file');
    return files[path];
  };
  assert.deepEqual(await samplerBackend('/cg',52,read),{containerPid:52,hostPid:13});
  await assert.rejects(samplerBackend('/cg',100,read),{constructor:PlacementError,message:/could not be mapped/});
  await assert.rejects(samplerBackend('/cg',0,read),{constructor:PlacementError,message:'Invalid sampler backend PID'});
  await assert.rejects(samplerBackend('/missing',52,read),{constructor:PlacementError,message:'Unable to read PostgreSQL cgroup members'});
  assert.deepEqual(await verifySamplerAffinity('/client',100,[0,7,8,15],read),[0,7,8,15]);
  assert.deepEqual(await samplerCpu('/client',13,read),{psqlNs:30000,postgresBackendNs:120000});
  files['/client/cpu.stat'] = 'user_usec 20\nsystem_usec 10\n';
  await assert.rejects(samplerCpu('/client',13,read),/Missing CPU usage counter/);
});

test('sampler slice, affinity and readback failures reject with PlacementError', async () => {
  const args = ['/client',100,container.housekeeping] as const;
  const files: Record<string,string> = {
    '/proc/100/cgroup':'0::/system.slice/docker-client.scope\n',
    '/proc/100/status':'Cpus_allowed_list:\t0,7-8,15',
    '/client/cpuset.cpus.effective':'0,7-8,15\n',
  };
  for (const [path,value] of Object.entries({
    '/proc/100/cgroup':'0::/fukulow796.slice/docker-client.scope\n',
    '/proc/100/status':'Cpus_allowed_list:\t0,7-8',
    '/client/cpuset.cpus.effective':'0,7-8\n',
  })) {
    await assert.rejects(verifySamplerAffinity(...args,async file => file === path ? value : files[file]),PlacementError,path);
    await assert.rejects(verifySamplerAffinity(...args,async file => {
      if (file === path) throw new Error('Unreadable file');
      return files[file];
    }),PlacementError,`unreadable ${path}`);
  }
  await assert.rejects(verifySamplerAffinity(...args,async path =>
    path === '/proc/100/status' ? 'Name:\tpsql' : files[path]),PlacementError);
});

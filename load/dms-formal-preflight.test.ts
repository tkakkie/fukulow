import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { localLimits } from './dms-formal-local.ts';
import { localPreflight } from './dms-formal-preflight.ts';
import { macRelative, ubuntuMachine, ubuntuRelative } from './dms-formal-platform.ts';
import { claimUbuntuHost, requireNativeDocker, requireUbuntuLimits, ubuntuWorkerFacts } from './dms-formal-ubuntu.ts';
import { measuredCpus, sets796 } from './harness-core/frequency-layout.ts';
import { GiB } from './dms-formal-storage.ts';
import { temporary } from './dms-formal-run-fixture.ts';
import type { Executor } from './dms-formal-exec.ts';

const machine = 'a'.repeat(64);
const info = { OSType:'linux', OperatingSystem:'Ubuntu 24.04.3 LTS', Architecture:'x86_64', CgroupVersion:'2', CgroupDriver:'systemd',
  NCPU:4, MemTotal:28*GiB, SecurityOptions:['name=seccomp'], Warnings:[] };
const state = { ubuntuMachine:machine, limits:{...localLimits,generatorCpu:0.5}, overhead:true,
  nodeVersion:'26.13.1', mode:'formal' as const, postgres:'pg', k6:'k6', caddy:'caddy' };

function preflightIO(platform: NodeJS.Platform) {
  const pins: string[][] = [];
  const journal: string[][] = [];
  const io = {
    platform, env:{}, machine:()=>machine,
    headroom: (path: string, bytes: number) => assert.deepEqual([path, bytes], ['/run', 2*GiB]),
    docker: async (args: string[]) => { pins.push(args); return ''; },
    command: async (program: string, args: string[]) => {
      if (program === 'node') { assert.deepEqual(args, ['--version']); return 'v26.13.1'; }
      if (program === 'docker') { assert.equal(platform, 'linux'); return 'unix:///run/docker.sock'; }
      if (program === 'journalctl') { assert.equal(platform, 'linux'); journal.push(args); return 'A current system entry'; }
      assert.fail(program);
    },
    readCpuLayout: () => {
      assert.equal(platform,'linux');
      return {coordinator:sets796.housekeeping,daemon:sets796.housekeeping,measurement:measuredCpus};
    },
    facts: async () => {
      assert.equal(platform, 'linux');
      return { nofile:'1048576', nrOpen:'1048576', somaxconn:'4096', ephemeralPorts:[32768,60999],
        thermal:{ at:'now', avgFreqKHz:[], temperaturesC:null, fansRpm:null } };
    },
  };
  return { io, pins, journal };
}

test('local preflight preserves the Mac probes while Ubuntu requires native Docker and records the host identity', async () => {
  const mac = preflightIO('darwin'), linux = preflightIO('linux');
  const desktop = { CgroupVersion:'2', OperatingSystem:'Docker Desktop' };
  const record = await localPreflight({...state, ubuntuMachine:undefined}, '/run', desktop, mac.io);
  assert.equal(record.label, macRelative);
  assert.equal(record.docker, desktop);
  assert.equal('native' in record, false);
  const native = await localPreflight(state, '/run', info, linux.io);
  assert.equal(native.label, ubuntuRelative);
  assert.equal(native.machine, machine);
  assert.match(native.kernel, /^linux /);
  assert.equal(native.native?.somaxconn, '4096');
  assert.equal(native.native?.capacity.clientCpuQuota,5.5);
  assert.deepEqual(native.native?.journal,{kernel:true,docker:true});
  assert.deepEqual(linux.journal,['_TRANSPORT=kernel','_SYSTEMD_UNIT=docker.service'].map(match=>
    ['--system','--quiet','--no-pager','--output=short-iso-precise','--boot','--lines=1',match]));
  assert.deepEqual(mac.journal,[]);
  assert.deepEqual(mac.pins, [['image','inspect','pg'], ['image','inspect','k6'], ['image','inspect','caddy']]);
  assert.deepEqual(linux.pins, mac.pins);
});

test('local preflight refuses unsupported OS, Node, cgroup, remote Docker, wrong host and over-large native limits', async () => {
  const {io} = preflightIO('linux');
  await assert.rejects(localPreflight(state, '/run', info, {...io, platform:'win32'}), /Unsupported local/);
  for (const platform of ['darwin','linux'] as const) {
    const {io} = preflightIO(platform);
    await assert.rejects(localPreflight({...state, nodeVersion:'0'}, '/run', info, io), /Pinned Node/);
    await assert.rejects(localPreflight(state, '/run', {...info,CgroupVersion:''}, io), /Pinned Node/);
  }
  for (const bad of [
    {OperatingSystem:'Docker Desktop'}, {Architecture:'aarch64'}, {CgroupVersion:'1'}, {CgroupDriver:'cgroupfs'},
    {Warnings:['WARNING: No memory limit support']}, {SecurityOptions:['name=rootless']}, {SecurityOptions:['name=userns']},
  ]) assert.throws(() => requireNativeDocker({...info,...bad}), /native rootful/);
  await assert.rejects(localPreflight(state, '/run', info, {...io, env:{DOCKER_HOST:'ssh://other'}}), /local Unix Docker socket/);
  await assert.rejects(localPreflight({...state,ubuntuMachine:'b'.repeat(64)}, '/run', info, io), /worker host mismatch/);
  await assert.rejects(localPreflight(state, '/run', {...info,MemTotal:17*GiB}, io), /memory caps leave no headroom/);
  await assert.rejects(localPreflight({...state,limits:{...localLimits,dbCpu:13}}, '/run', info, io), /Docker would refuse the db CPU cap/);
  assert.throws(() => ubuntuMachine(() => '0'.repeat(32)), /invalid/);
});

test('Ubuntu checks role totals independently of the daemon ceiling and preserves default pool-overhead caps',async()=>{
  const {io,pins}=preflightIO('linux');
  const formal=await localPreflight({...state,limits:localLimits},'/run',info,io);
  assert.equal(formal.limits.generatorCpu,1);
  assert.deepEqual(formal.native?.capacity,
    {daemonCpuLimit:4,serverCpuQuota:4,clientCpuQuota:11,generators:11,memoryBytes:17*GiB});
  assert.deepEqual(pins,[['image','inspect','pg'],['image','inspect','k6'],['image','inspect','caddy']]);
  const misleadingInfo={...info,NCPU:16};
  assert.throws(()=>requireUbuntuLimits(misleadingInfo, {...localLimits,appCpu:4.01}, 2),/Docker would refuse the app CPU cap.*maximum 4/);
  assert.throws(()=>requireUbuntuLimits(info, {...localLimits,generatorCpu:4.01}, 11),/Docker would refuse the generator CPU cap.*maximum 4/);
  assert.throws(()=>requireUbuntuLimits(info, {...localLimits,dbCpu:4,appCpu:3}, 2),/App and DB CPU caps total 7.*6 #796 server CPUs/);
  assert.deepEqual(requireUbuntuLimits(info,{...localLimits,appCpu:4},2),
    {daemonCpuLimit:4,serverCpuQuota:6,clientCpuQuota:2,generators:2,memoryBytes:8*GiB});
  assert.equal(requireUbuntuLimits(info,{...localLimits,appCpu:2,dbCpu:3,generatorCpu:3},2).clientCpuQuota,6);
  const seed=await localPreflight({...state,limits:localLimits,seedDiagnostic:true},'/run',info,io);
  assert.equal(seed.native?.capacity.generators,0);
  assert.equal(seed.native?.capacity.memoryBytes,6*GiB);
});

test('Ubuntu journal access fails preflight before setup on denied or silently empty sources',async()=>{
  for(const [source,match] of [['kernel','_TRANSPORT=kernel'],['Docker daemon','_SYSTEMD_UNIT=docker.service']]) {
    for(const reply of ['', '-- No entries --', new Error('Permission denied')]) {
      const {io,pins}=preflightIO('linux');
      await assert.rejects(localPreflight(state,'/run',info,{...io,command:async(program,args)=>{
        if(program!=='journalctl' || args.at(-1)!==match)return io.command(program,args);
        if(reply instanceof Error)throw reply;
        return reply;
      }}),new RegExp(`readable ${source} entries.*without sudo`));
      assert.deepEqual(pins,[]);
    }
  }
  const {io,journal}=preflightIO('linux');
  const smoke=await localPreflight({...state,mode:'smoke',overhead:false},'/run',info,io);
  assert.equal(smoke.native?.capacity.generators,2);
  assert.deepEqual(journal,[]);
});

test('Ubuntu refuses occupied ports, leftover containers and unreadable or insufficient kernel limits', async () => {
  const sys = ['1048576','1048576','4096','32768 60999'];
  const command = (output = sys, containers = '', port = '') => async (program:string, args:string[]) => {
    if (program === 'docker') { assert.deepEqual(args, ['ps','-aq']); return containers; }
    if (program === 'ss') { assert.deepEqual(args, ['-H','-ltn','sport = :18443']); return port; }
    assert.match(args[1]!, /ulimit -Hn.*somaxconn.*ip_local_port_range/);
    return output.join('\n');
  };
  const thermal = () => ({at:'now',avgFreqKHz:[],temperaturesC:{ 'k10temp/Tctl':40 },fansRpm:null});
  assert.deepEqual(await ubuntuWorkerFacts(command(), thermal), {
    nofile:sys[0], nrOpen:sys[1], somaxconn:sys[2], ephemeralPorts:[32768,60999], thermal:thermal(),
  });
  await assert.rejects(ubuntuWorkerFacts(command(sys,'foreign')), /empty Docker/);
  await assert.rejects(ubuntuWorkerFacts(command(sys,'','occupied')), /port .* in use/);
  for (const limits of [['65535',...sys.slice(1)], [sys[0],'65535',...sys.slice(2)], [sys[0],sys[1],'0',sys[3]]])
    await assert.rejects(ubuntuWorkerFacts(command(limits)), /nofile or TCP/);
  await assert.rejects(ubuntuWorkerFacts(command([...sys.slice(0,3),'bad'])), /unreadable/);
  await assert.rejects(ubuntuWorkerFacts(command([...sys.slice(0,3),'1024 65535'])), /overlaps/);
});

test('Ubuntu claims the shared main checkout marker and refuses an existing or alternate HOST-BUSY', async t => {
  const root = temporary(t), marker = join(root,'runs/HOST-BUSY'), alternate = join(root,'HOST-BUSY');
  mkdirSync(join(root,'runs'));
  const exec: Executor = async ({program,args}) => {
    assert.equal(program,'git');
    assert.deepEqual(args,['-C',root,'rev-parse','--path-format=absolute','--git-common-dir']);
    return { code:0, stdout:join(root,'.git') };
  };
  const env = { DOCKER_HOST:'unix:///run/docker.sock' };
  const release = await claimUbuntuHost(exec,root,'test',undefined,env);
  assert.equal(existsSync(marker),true);
  await assert.rejects(claimUbuntuHost(exec,root,'second',undefined,env), /HOST-BUSY exists/);
  release();
  assert.equal(existsSync(marker),false);
  writeFileSync(alternate,'launcher owns this marker');
  await assert.rejects(claimUbuntuHost(exec,root,'second',undefined,{...env,FUKULOW_HOST_BUSY:alternate}), /HOST-BUSY exists/);
  assert.equal(existsSync(marker),false);
});

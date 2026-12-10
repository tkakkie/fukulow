import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { captureUbuntuHost } from '../move/diagnostic-host.ts';
import { clockStepToleranceMs, workers } from '../launcher/launcher.ts';
import { launcherArtifacts, launcherClaim } from '../slice5/ubuntu-options.ts';
import { bootProblems, bootSnapshot, checkBootConditions, checkLauncherPreflight, hostPlacement, preflightHost,
  readDockerInfo, ubuntuHostProblems } from '../slice5/ubuntu-host.ts';
import { verifyContainer, type Placement } from '../slice5/ubuntu-placement.ts';
import { command } from '../slice5/stack.ts';
import { cpuFile } from '../diag-621/c3-observer.ts';
import type { Runtime } from '../diag-621/c3-runtime.ts';

export function hostGuard(out: string, chainDir: string) {
  if (process.platform !== 'linux') throw new Error('Topic-send requires the #796 Ubuntu host');
  const claim = launcherClaim(process.env);
  const artifacts = launcherArtifacts(claim, chainDir);
  checkLauncherPreflight(artifacts);
  preflightHost(readDockerInfo(), out);
  const boot = bootSnapshot();
  const read = () => {
    const currentClaim = launcherClaim(process.env);
    if (JSON.stringify(currentClaim) !== JSON.stringify(claim)) throw new Error('HOST-BUSY claim changed');
    const placement = hostPlacement();
    if (placement.problem) throw new Error(placement.problem);
    return { claim, placement, conditions: checkBootConditions() };
  };
  const pre = { ...read(), boot };
  const before = bootProblems(boot);
  if (before.length) throw new Error(before.join(', '));
  return { pre, finish() {
    const post = { ...read(), boot: bootSnapshot() };
    return { post, reasons: bootProblems(boot, post.boot) };
  } };
}

type Role = 'client' | 'server';
type DockerState = { Status: string; Running: boolean; Restarting: boolean; OOMKilled: boolean; Pid: number };
const containerFailure = 'container failed, restarted, OOM-killed or swapped';

export function cellHost(o: { out: string; runtime: Pick<Runtime, 'docker'>; containers: [string, Role][] }) {
  const { docker } = o.runtime;
  const host = captureUbuntuHost(o.out);
  if (!host) throw new Error('Ubuntu host record is unavailable');
  const reasons = new Set<string>();
  const placement: Placement[] = [];
  const checks: unknown[] = [];
  const names = new Set(o.containers.map(([name]) => name));
  const started = new Set<string>();
  const stopping = new Set<string>();
  function containerState(name: string, id: string) {
    const readState = () => JSON.parse(docker('inspect workload state', ['inspect', '--format',
      '[{{json .State}},{{.RestartCount}}]', id])) as [DockerState, number];
    let [state, restart] = readState();
    let swap: number | null = null;
    if (state.Running) started.add(name);
    if (state.Running && !state.Restarting) {
      try {
        const cpu = cpuFile(String(state.Pid));
        swap = Number(readFileSync(resolve(cpu, '../memory.swap.current'), 'utf8'));
        if (swap !== 0) reasons.add(containerFailure);
      } catch (error) {
        // A planned exit can remove the cgroup after the Docker snapshot.
        const { code } = error as NodeJS.ErrnoException;
        if (!stopping.has(name) || (code !== 'ENOENT' && code !== 'ESRCH')) throw error;
        [state, restart] = readState();
        if (state.Running && !state.Restarting) throw error;
      }
    }
    const { Running: running, Restarting: restarting, OOMKilled: oom, Status: status } = state;
    const expectedIdle = (status === 'created' && !started.has(name)) || (status === 'exited' && stopping.has(name));
    if ((!running && !expectedIdle) || restarting || oom || restart !== 0)
      reasons.add(containerFailure);
    return { name, running, oom, restart, swap };
  }
  function inspect() {
    launcherClaim(process.env);
    const list = docker('check for foreign containers', ['ps', '--format', '{{.Names}}']).split('\n').filter(Boolean);
    if (list.some(name => !names.has(name))) reasons.add('foreign container appeared');
    const processes = workers(command('ps', ['-axo', 'pid=,command=']), process.pid).flatMap(line => {
      const owner = line.split(/\s+/, 1)[0];
      try {
        const group = /^0::(\/[^\n]*)$/m.exec(readFileSync(`/proc/${owner}/cgroup`, 'utf8'))?.[1];
        return [{ line, group }];
      } catch { return []; }
    });
    const own = docker('list workload containers', ['ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}}'])
      .split('\n').filter(Boolean).map(row => row.split(/\s+/)).filter(([, name]) => names.has(name));
    const scopes = new Set(own.map(([id]) => `docker-${id}.scope`));
    const foreign = processes.filter(({ group }) => !group?.split('/').some(scope => scopes.has(scope))).map(({ line }) => line);
    if (foreign.length) reasons.add('foreign measurement worker process appeared');
    const states = own.map(([id, name]) => containerState(name, id));
    if ([...started].some(name => !own.some(([, ownName]) => ownName === name))) reasons.add(containerFailure);
    checks.push({ at: Date.now(), list, foreign, states });
  }
  const checked = () => { try { inspect(); } catch (error) { reasons.add((error as Error).message); } };
  const timer = setInterval(checked, 5000);
  return {
    placement(name: string, role: Role) {
      verifyContainer(name, role, row => placement.push(row));
      started.add(name);
    },
    expectStop(name: string) { stopping.add(name); },
    sample: checked,
    finish() {
      clearInterval(timer);
      const records = host.finish();
      if (!records.before || !records.after) reasons.add('host pre or post record missing');
      for (const record of [records.before, records.after]) {
        if (!record) continue;
        for (const why of ubuntuHostProblems(record)) reasons.add(why);
        if (!record.meminfoKiB || record.meminfoKiB.SwapTotal !== record.meminfoKiB.SwapFree)
          reasons.add('host swap used or unavailable');
      }
      const clockOffsets = records.samples.map(row => Date.parse(row.at) - row.monoMs);
      if (clockOffsets.some(offset => !Number.isFinite(offset)) ||
          Math.max(...clockOffsets) - Math.min(...clockOffsets) > clockStepToleranceMs)
        reasons.add('host clock stepped during the cell');
      if (hostPlacement().problem) reasons.add('host CPU-set check failed');
      return { ...records, placement, checks, reasons: [...reasons] };
    },
  };
}

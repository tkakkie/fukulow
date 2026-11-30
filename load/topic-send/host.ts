import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { captureUbuntuHost } from '../move/diagnostic-host.ts';
import { clockStepToleranceMs, workers } from '../launcher/launcher.ts';
import { launcherArtifacts, launcherClaim } from '../slice5/ubuntu-options.ts';
import { bootProblems, bootSnapshot, checkBootConditions, checkLauncherPreflight, hostPlacement, preflightHost,
  readDockerInfo, ubuntuHostProblems } from '../slice5/ubuntu-host.ts';
import { verifyContainer } from '../slice5/ubuntu-placement.ts';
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

export function cellHost(o: { out: string; runtime: Runtime; containers: [string, Role][] }) {
  const { docker, pid } = o.runtime;
  const host = captureUbuntuHost(o.out);
  if (!host) throw new Error('Ubuntu host record is unavailable');
  const reasons = new Set<string>();
  const placement: unknown[] = [];
  const checks: unknown[] = [];
  const names = new Set(o.containers.map(([name]) => name));
  function inspect() {
    launcherClaim(process.env);
    const list = docker('check for foreign containers', ['ps', '--format', '{{.Names}}']).split('\n').filter(Boolean);
    if (list.some(name => !names.has(name))) reasons.add('foreign container appeared');
    const ps = workers(command('ps', ['-axo', 'pid=,command=']), process.pid);
    const foreign = ps.filter(line => {
      const owner = line.split(/\s+/, 1)[0];
      try {
        const group = readFileSync(`/proc/${owner}/cgroup`, 'utf8');
        return !placement.some(entry => group.includes((entry as { cgroup?: string }).cgroup ?? '\u0000'));
      } catch { return false; }
    });
    if (foreign.length) reasons.add('foreign measurement worker process appeared');
    const states = o.containers.filter(([name]) => list.includes(name)).map(([name]) => {
      const [running, oom, restart] = JSON.parse(docker('inspect workload state', ['inspect', '--format',
        '[{{.State.Running}},{{.State.OOMKilled}},{{.RestartCount}}]', name]));
      const cpu = cpuFile(pid(name));
      const swap = Number(readFileSync(resolve(cpu, '../memory.swap.current'), 'utf8'));
      if (!running || oom || restart !== 0 || swap !== 0) reasons.add('container failed, restarted, OOM-killed or swapped');
      return { name, running, oom, restart, swap };
    });
    checks.push({ at: Date.now(), list, foreign, states });
  }
  const checked = () => { try { inspect(); } catch (error) { reasons.add((error as Error).message); } };
  const timer = setInterval(checked, 5000);
  return {
    placement(name: string, role: Role) {
      verifyContainer(name, role, row => placement.push(row));
    },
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

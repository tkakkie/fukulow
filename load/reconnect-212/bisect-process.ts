import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

type Member = { parent: number; group: number };
type Group = { id: number; ancestors: Set<number> };
type Options = { cwd: string; env: NodeJS.ProcessEnv; fd: number; signal: AbortSignal };
const pollMs = 25;
const stopMs = 5_000;

function processTable() {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], {
    encoding: 'utf8', timeout: 1_000, killSignal: 'SIGKILL',
  });
  if (ps.status !== 0) throw new Error('cannot read process groups', { cause: ps.error ?? ps.stderr?.trim() });
  const members = new Map<number, Member>();
  for (const line of ps.stdout.trim().split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (!row) throw new Error('cannot parse process groups');
    members.set(Number(row[1]), { parent: Number(row[2]), group: Number(row[3]) });
  }
  members.delete(ps.pid);
  return members;
}

function otherMembers(members: Map<number, Member>, { id, ancestors }: Group): number[] {
  if (members.get(process.pid)?.group !== id) throw new Error('cannot verify the bisect process group');
  return [...members].filter(([pid, member]) => member.group === id && !ancestors.has(pid)).map(([pid]) => pid);
}

function probeGroup(): Group {
  const members = processTable();
  const id = members.get(process.pid)?.group ?? 0;
  // The driver leads the job group on Linux. On Mac, caffeinate can be the group leader.
  const ancestors = new Set([process.pid]);
  let parent = members.get(process.pid)?.parent;
  while (parent !== undefined && members.get(parent)?.group === id && !ancestors.has(parent)) {
    ancestors.add(parent);
    parent = members.get(parent)?.parent;
  }
  const group = { id, ancestors };
  if (id <= 1 || !ancestors.has(id) || otherMembers(members, group).length > 0) {
    throw new Error('reconnect bisect requires a dedicated launcher job process group');
  }
  return group;
}

async function stopGroup(group: Group, exited: () => boolean): Promise<boolean> {
  const deadline = performance.now() + stopMs;
  let foundProcesses = false;
  let empty = false;
  do {
    const remaining = otherMembers(processTable(), group);
    // Use the group to find orphans even after Cargo exits. Never signal the driver or its launcher wrapper.
    for (const pid of remaining) {
      foundProcesses = true;
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    // Confirm again after the direct child has been reaped to cover a fork during the snapshot.
    const nowEmpty = exited() && remaining.length === 0;
    if (nowEmpty && empty) return foundProcesses;
    empty = nowEmpty;
    await delay(pollMs);
  } while (performance.now() < deadline);
  throw new Error('probe processes remain after SIGKILL');
}

export function probeProcesses() {
  let stopped = true;
  return {
    get stopped() { return stopped; },
    async run(command: readonly [string, ...string[]], { cwd, env, fd, signal }: Options): Promise<string | null> {
      signal.throwIfAborted();
      const group = probeGroup();
      // Inherit the launcher job group so its stop and liveness checks also cover Cargo and its children.
      const cargo = spawn(command[0], command.slice(1), { cwd, env, stdio: ['ignore', fd, fd] });
      stopped = false;
      let exited = false;
      const exit = once(cargo, 'exit').finally(() => { exited = true; });
      let onAbort = () => {};
      const abort = new Promise<never>((_, reject) => { onAbort = () => reject(signal.reason); });
      signal.addEventListener('abort', onAbort, { once: true });
      let lingering: boolean;
      let result;
      try {
        result = await Promise.race([exit, abort]);
      } finally {
        try {
          lingering = await stopGroup(group, () => exited);
          stopped = true;
        } catch (error) {
          // Let the launcher independently stop the group. Keep the driver lock and its checkout.
          cargo.unref();
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`probe stop unconfirmed: ${reason}`, { cause: error });
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      }
      signal.throwIfAborted();
      if (lingering) return 'probe processes outlived Cargo';
      const [status, terminatedBy] = result;
      return status === 0 ? null : `cargo exited with ${status ?? terminatedBy}`;
    },
  };
}

import { join } from 'node:path';
import { writeJson } from './pool-before-after-artifacts.ts';

type Docker = (...args: string[]) => string;

// The shell becomes k6 with the same PID and affinity after host verification.
export const placementGate = [
  '--entrypoint','/bin/sh',
] as const;
export const gatedGeneratorCommand = [
  '-ec','i=0; while [ ! -f /fixture/placement-ready ]; do i=$((i + 1)); [ "$i" -lt 300 ] || exit 78; sleep 0.1; done; exec /usr/bin/k6 "$@"',
  'pool-519','run','--log-format=raw','load/pool-before-after-load.ts',
] as const;

export function generatorPlacementEnd() {
  // k6's raw stderr logger terminates the marker with a newline.
  const line = '\nPOOL_PLACEMENT_END\r\n';
  let tail = '\n';
  return (chunk: string) => {
    const text = tail+chunk;
    if (/\nPOOL_PLACEMENT_END\r?\n/.test(text)) return true;
    tail = text.slice(-line.length);
    return false;
  };
}

export function generatorShortfall(ceilings: readonly number[]) {
  let partial = '';
  let stopped = false;
  return (chunk: string) => {
    if (stopped) return;
    const lines = (partial+chunk).split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) {
      const match = /^Insufficient VUs, reached (\d+) active VUs and cannot initialize more\r?$/.exec(line);
      if (!match || !ceilings.includes(Number(match[1]))) continue;
      stopped = true;
      return {reason:'target load not generated',signal:line.trim(),ceiling:Number(match[1]),observedAt:Date.now()};
    }
  };
}

export function saveGeneratorExit(dir: string, docker: Docker, name: string, dockerRunExitCode: number | null, save=writeJson) {
  let exitCode: number | null = null;
  let oomKilled: boolean | null = null;
  let inspectError: string | undefined;
  try {
    const state = JSON.parse(docker('container','inspect','--format',
      '{"exitCode":{{.State.ExitCode}},"oomKilled":{{.State.OOMKilled}}}',name));
    if (!Number.isInteger(state.exitCode) || typeof state.oomKilled !== 'boolean') {
      throw new Error('Invalid generator exit state');
    }
    ({exitCode,oomKilled} = state);
  } catch {
    inspectError = 'Could not read Docker container exit state';
  }
  save(join(dir,'generator-exit.json'),{dockerRunExitCode,exitCode,oomKilled,inspectError});
}

export function removeWorkloadContainer(docker: Docker, name: string) {
  try {
    docker('rm','-f',name);
  } catch (error) {
    // A failed launch or earlier cleanup may have left no container to remove.
    if (docker('container','ls','--all','--quiet','--filter',`name=^/${name}$`)) throw error;
  }
}

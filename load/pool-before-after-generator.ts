import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Docker = (...args: string[]) => string;

export function saveGeneratorExit(dir: string, docker: Docker, name: string, dockerRunExitCode: number | null) {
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
  writeFileSync(join(dir,'generator-exit.json'),JSON.stringify({dockerRunExitCode,exitCode,oomKilled,inspectError},null,2));
}

export function removeGenerator(docker: Docker, name: string) {
  try {
    docker('rm','-f',name);
  } catch (error) {
    // A failed launch or earlier cleanup may have left no container to remove.
    if (docker('container','ls','--all','--quiet','--filter',`name=^/${name}$`)) throw error;
  }
}

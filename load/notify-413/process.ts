import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../..', import.meta.url));
export const git = (...args: string[]) => command('git', args).trim();

export function command(program: string, args: string[], options: { cwd?: string; timeout?: number; input?: string | Buffer;
  env?: NodeJS.ProcessEnv } = {}) {
  try {
    return execFileSync(program, args, { cwd: root, timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8', maxBuffer: 320 * 1024 ** 2, ...options });
  } catch (error) {
    const result = error as { status?: number; code?: string; signal?: string };
    throw new Error(`${program} ${args[0]} failed (${result.status ?? result.code ?? result.signal})`);
  }
}

export function archive(commit: string, destination: string) {
  const tar = execFileSync('git', ['archive', commit], { cwd: root, timeout: 60_000, maxBuffer: 128 * 1024 ** 2 });
  command('tar', ['-xf', '-', '-C', destination], { input: tar, timeout: 60_000 });
}

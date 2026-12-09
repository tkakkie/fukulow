import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../..', import.meta.url))

export function docker(args: string[], input?: string, timeout = 30_000, env = process.env) {
  try {
    return execFileSync('docker', args, { cwd: root, env, input, timeout, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    const result = error as { status?: number; code?: string; signal?: string }
    throw new Error(`Docker ${args.slice(0, 2).join(' ')} failed (${result.status ?? result.code ?? result.signal})`)
  }
}

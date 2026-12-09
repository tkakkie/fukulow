import { join } from 'node:path'

export const startupSmokeModes = ['normal', 'guard', 'hold'] as const
export type StartupSmokeMode = typeof startupSmokeModes[number]

export function startupSmokeMode(value: string | undefined): StartupSmokeMode {
  const mode = startupSmokeModes.find(entry => entry === value)
  if (!mode) throw new Error('Expected startup smoke mode normal, guard, or hold')
  return mode
}

export function startupSmokeWorker(env: NodeJS.ProcessEnv, platform = process.platform) {
  const raw = env.FIRST_PAINT_STARTUP_SMOKE
  if (!raw) return undefined
  const owner = env.FUKULOW_LAUNCH_SESSION
  const [token, variant, extra] = raw.split(':')
  if (platform !== 'linux' || !owner || !/^[a-f0-9-]{36}$/.test(owner) || token !== owner || extra !== undefined ||
      !env.FUKULOW_STARTUP_OUTPUT || env.FIRST_PAINT_OUT !== join(env.FUKULOW_STARTUP_OUTPUT, 'capture') ||
      !env.FUKULOW_STARTUP_TEARDOWN || env.FIRST_PAINT_STARTUP_MODE !== '--rehearsal' ||
      env.FIRST_PAINT_RUNS !== '0' || env.FIRST_PAINT_WARMUP !== '0' || env.FIRST_PAINT_STARTUP_WORKER !== '0') {
    throw new Error('Startup smoke requires a disposable, supervised, unscored Linux worker')
  }
  return startupSmokeMode(variant)
}

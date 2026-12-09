import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type StartupOwnership = { owner: string; directory: string }
export const startupOwnerLabel = 'io.fukulow.first-paint-startup-owner'
export const ownerFilter = (owner: string) => `${startupOwnerLabel}=${owner}`
export const browserMarker = (owner: string) => `--fukulow-startup-owner=${owner}`

export function startupOwnership(env = process.env): StartupOwnership {
  const owner = env.FUKULOW_LAUNCH_SESSION
  const directory = env.FUKULOW_STARTUP_TEARDOWN
  if (!owner || !/^[a-f0-9-]{36}$/.test(owner) || !directory) throw new Error('Startup matrix requires its launcher supervisor')
  return { owner, directory }
}

export type Teardown = { owner: string; confirmed: boolean; reason: string }
export const teardownPath = (directory: string) => join(directory, 'status.json')
export function writeTeardown(directory: string, status: Teardown) {
  const path = teardownPath(directory)
  const scratch = `${path}.${process.pid}.tmp`
  writeFileSync(scratch, JSON.stringify(status))
  renameSync(scratch, path)
}

export function browserReceipts(directory: string) {
  return readdirSync(directory).filter(name => /^browser-\d+$/.test(name)).map(name => {
    const path = join(directory, name)
    const pid = Number(readFileSync(path, 'utf8').trim())
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid Chromium process receipt ${name}`)
    return { pid, path }
  })
}

export function initializeTeardown(directory: string) {
  mkdirSync(directory, { mode: 0o700 })
}

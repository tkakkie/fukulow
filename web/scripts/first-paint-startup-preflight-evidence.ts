import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cpuList } from '../../load/harness-core/cpusets.ts'
import { placementProblem } from '../../load/slice5/ubuntu-placement.ts'
import { sets796 } from '../../load/harness-core/frequency-layout.ts'
import { startupCgroup } from '../../load/startup-1367-diag/startup-scope.ts'
import { affinityReceiptFile, injectedAffinityFailure } from './first-paint-startup-affinity-receipt.ts'
import { startupJson } from './first-paint-startup-preflight-teardown.ts'
import { startupSmokeCaptureFile } from './first-paint-startup-smoke-capture.ts'
import { STARTUP_SERVICES } from './first-paint-startup-plan.ts'

type ScopeEvidence = { owner: string; pid: number; scope: string; cgroup: string; effectiveCpus: string }
type CaptureEvidence = { sampling: boolean; worker: number; documentStatus: number; reachedTimeline: boolean }

export const startupSmokeCapturePath = (out: string) => join(out, 'capture', startupSmokeCaptureFile)
const jsonl = (file: string) => readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
const pid = (value: number) => Number.isSafeInteger(value) && value > 1

export function startupSmokeEvidence(out: string, owner: string, complete: boolean) {
  const scope = startupJson(join(out, 'scope.json')) as ScopeEvidence
  const expected = startupCgroup(owner)
  const cpus = cpuList(sets796.client)
  const capture = startupJson(startupSmokeCapturePath(out)) as CaptureEvidence
  const checked = startupJson(join(out, 'capture', 'client-placement.json'))
  const server = jsonl(join(out, 'capture', 'server-placement.jsonl'))
  if (capture.sampling !== false || !pid(capture.worker) || capture.documentStatus !== 200 || capture.reachedTimeline !== true) {
    throw new Error('Missing successful unscored startup capture')
  }
  if (scope.owner !== owner || !pid(scope.pid) || scope.scope !== expected || scope.cgroup !== `0::${expected}` ||
      scope.effectiveCpus !== cpus || checked.pid !== capture.worker || checked.cgroup !== expected ||
      cpuList(checked.cpuset) !== cpus || cpuList(checked.affinity) !== cpus ||
      server.length !== STARTUP_SERVICES.length || !STARTUP_SERVICES.every(service => server.some(row =>
        row.service === service && row.role === 'server' && !row.problem && cpuList(row.expected) === cpuList(sets796.server) &&
        !placementProblem(row)))) {
    throw new Error('Missing or mismatched smoke scope/client/server placement receipts')
  }
  const affinity = jsonl(join(out, 'capture', affinityReceiptFile))
  const boundaries = ['after-launch', 'page-setup', 'after-capture', ...(complete ? ['before-close'] : [])]
  if (affinity.length !== boundaries.length || !affinity.every((row, i) => row.boundary === boundaries[i] &&
      row.owner === owner && row.scope === expected && row.worker === capture.worker && pid(row.leader) &&
      row.leader === affinity[0].leader && row.effectiveCpus === cpus &&
      Number.isSafeInteger(row.processCount) && row.processCount > 0 &&
      Number.isSafeInteger(row.threadCount) && row.threadCount >= row.processCount &&
      row.run === (i === 1 || i === 2 ? 1 : undefined))) {
    throw new Error('Missing or mismatched Chromium affinity boundary receipts')
  }
  if (existsSync(join(out, 'capture', 'results.json'))) throw new Error('Smoke produced scored results')
  return { scope, capture, affinity, clientPlacement: checked, serverPlacement: server }
}

export function checkStartupGuardSmoke(out: string, owner: string) {
  const matrix = startupJson(join(out, 'matrix.json'))
  const log = readFileSync(join(out, 'capture', 'run.log'), 'utf8')
  const failure = `Chromium guard: Error: ${injectedAffinityFailure}`
  if (matrix.owner !== owner || matrix.sampling !== false || matrix.outcome !== 'INVALID' ||
      !matrix.failure?.includes(failure) || !log.includes(failure) ||
      ['results.json', 'startup-screenshots', affinityReceiptFile, startupSmokeCaptureFile].some(file => existsSync(join(out, 'capture', file)))) {
    throw new Error('Injected affinity failure did not stop the disposable matrix before capture')
  }
  return { matrixOutcome: matrix.outcome, guardFailure: matrix.failure }
}

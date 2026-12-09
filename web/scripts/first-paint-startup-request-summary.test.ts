import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { validStartupRuns, type StartupAttempt } from './first-paint-startup-cells.ts'
import { compareStartupUpstreamMs } from './first-paint-startup-criteria.ts'
import type { ProxyRequest } from './first-paint-startup-fault.ts'
import { startupCellId, startupCellKey, startupCells } from './first-paint-startup-plan.ts'
import type { ScheduleResult } from './first-paint-startup-schedule.ts'
import { startupRequestPathClass } from './first-paint-startup-request-records.ts'
import { summarizeStartupRequestTraces } from './first-paint-startup-request-summary.ts'
import { summarizeStartupMatrix } from './first-paint-startup-summary.ts'

const org = '/api/v1/orgs/secret-org'
const cell = startupCells.find((cell) => startupCellId(cell) === 'A′-F0-root-unthrottled')!
const timeOrigin = 1000

function request(path: string, from: number, to: number): ProxyRequest {
  return {
    path, method: 'GET', status: 200, outcome: 'response', upgrade: false, error: null,
    startAt: timeOrigin + from, endAt: timeOrigin + to, upstreamMs: to - from, proxyMs: to - from,
    headersAt: timeOrigin + to - 1, bodyEndAt: timeOrigin + to,
    transfer: { upstreamDispatchAt: timeOrigin + from, upstreamCompleteAt: timeOrigin + to,
      upstreamBodyBytes: 42, downstreamBodyBytes: 42 },
  }
}

function navigation(proxyRequests: ProxyRequest[]) {
  return {
    run: 2, timeOrigin, capMs: 20_000, proxyRequests,
    observation: { cutoffMs: 30, socketReadyMs: 12, listVisibleMs: null, reconcileEndMs: null,
      wasmInitResolvedMs: null, marks: [], requests: [] },
  }
}

it('retains ordered C7 inputs and accounts for overlapping intervals and endpoint bytes', () => {
  const proxyRequests = [
    request(org + '/startup?token=secret&timeline=false', 10, 20),
    request(org + '/me', 7, 12),
    request(org + '/initial-timeline?history_generation=secret', 11, 15),
    request(org + '/initial-timeline?channel_id=secret-channel', 13, 19),
    request(org + '/me', 12, 15),
    request('/o/secret-org/c/secret-channel?token=secret', 0, 4),
  ]
  const result = summarizeStartupRequestTraces(cell, [navigation(proxyRequests)])
  const [row] = result.navigations
  expect(row).toMatchObject({
    arm: 'A′', cell: 'A′-F0-root-unthrottled', navigation: 1, attempt: 2, timeOrigin, cutoffMs: 30,
    upstream: { dispatched: 6, completed: 6, sumMs: 32, unionMs: 17, overlapMs: 15, dispatchToHeadersMs: 26, headersToEndMs: 6 },
    c7: { inputs: [{ requestIndex: 1, durationMs: 5 }, { requestIndex: 0, durationMs: 10 },
      { requestIndex: 3, durationMs: 6 }], sumMs: 21, unionMs: 13, overlapMs: 8, dispatchToHeadersMs: 18, headersToEndMs: 3,
      endpointBytes: { '/api/v1/orgs/:org/startup?timeline=false': { upstream: 42, downstream: 42 } } },
  })
  expect(result.c7?.endpoints['/api/v1/orgs/:org/startup?timeline=false']).toMatchObject({
    upstreamBodyBytes: { observed: 1, total: 42 }, downstreamBodyBytes: { observed: 1, total: 42 },
    phasesMs: { dispatchToHeaders: { p50: 9 }, headersToEnd: { p50: 1 } },
  })
  expect(JSON.stringify(result)).not.toMatch(/secret|token|channel_id/)
  expect(startupRequestPathClass('/assets/secret.wasm?token=secret')).toBe('/assets/*.wasm')
  expect(startupRequestPathClass('/api/v1/orgs/secret/channels/secret/timeline?after=secret'))
    .toBe('/api/v1/orgs/:org/channels/:channel/timeline')
  expect(startupRequestPathClass('/auth/reset/secret')).toBe('/other')
})

it('preserves missing and partial inputs without making an incomplete C7 sum or interval look complete', () => {
  const me = request(org + '/me', 7, 12)
  const list = request(org + '/startup?timeline=false', 10, 20)
  const t = request(org + '/initial-timeline', 13, 19)
  const { navigations: [missing, partial, failed], c7 } = summarizeStartupRequestTraces(cell, [
    navigation([me, list]),
    navigation([me, { ...list, transfer: undefined }, t]),
    navigation([me, list, { ...t, outcome: 'client-abort', upstreamMs: null,
      transfer: { ...t.transfer!, upstreamCompleteAt: null, downstreamBodyBytes: 0 } }]),
  ])
  expect(missing.c7).toMatchObject({ inputs: [expect.anything(), expect.anything(), { requestIndex: null, durationMs: null }],
    sumMs: null, unionMs: null, overlapMs: null })
  expect(partial.c7).toMatchObject({ sumMs: 21, unionMs: null, overlapMs: null })
  expect(failed.c7).toMatchObject({ sumMs: null, unionMs: null, overlapMs: null })
  expect(failed.upstream).toMatchObject({ dispatched: 3, completed: 2 })
  expect(c7).toMatchObject({ sumMs: { observed: 1, p50: 21 }, unionMs: { observed: 0, p50: null } })
})

const archive = process.env.FIRST_PAINT_TRACE_ARCHIVE

it.skipIf(!archive)('reconstructs all eight exact saved Mac C7 comparisons from the copied-back fields', () => {
  const read = (path: string) => JSON.parse(readFileSync(join(archive!, path), 'utf8'))
  type ArchivedRow = ReturnType<typeof summarizeStartupMatrix>[number] & { reports: string[] }
  const saved: ArchivedRow[] = read('summary.json')
  const planned = startupCells.filter((cell) => saved.some(({ id }) => id === startupCellId(cell)))
  const selected: ScheduleResult = {}
  for (const cell of planned) {
    const id = startupCellId(cell)
    const { reports } = saved.find((row) => row.id === id)!
    selected[id] = { reports, failures: [], runs: reports.flatMap((report) => {
      const raw = read(report).rawCells[startupCellKey(cell)] as StartupAttempt[]
      return validStartupRuns(raw)
    }) }
  }

  const original = summarizeStartupMatrix(selected, true, planned)
  const traced = summarizeStartupMatrix(selected, true, planned, true)
  expect(traced.map(({ requestTraces, ...row }) => row)).toEqual(original)
  const exportRows: typeof traced = JSON.parse(JSON.stringify(traced))
  function scores(row: typeof traced[number]) {
    const navigations = row.requestTraces!.navigations
    expect(navigations).toHaveLength(row.validNavigations)
    return navigations.map(({ c7, requests }) => {
      expect(c7?.sumMs).not.toBeNull()
      return c7!.inputs.reduce((sum, { requestIndex }) => {
        const request = requests[requestIndex!]
        expect(request.status).toBe(200)
        expect(request.dispatchMs).not.toBeNull()
        expect(request.upstreamEndMs).not.toBeNull()
        return sum + (request.upstreamEndMs! - request.dispatchMs!)
      }, 0)
    })
  }
  let checks = 0
  for (const row of exportRows) {
    expect(row.requestTraces?.navigations).toHaveLength(row.validNavigations)
    if (!row.proxyUpstreamMs) continue
    const baseline = exportRows.find(({ id }) => id === startupCellId({ ...row, arm: 'A' }))!
    expect(compareStartupUpstreamMs(scores(row), scores(baseline), 5)).toEqual(saved.find(({ id }) => id === row.id)!.proxyUpstreamMs)
    checks++
  }
  expect(checks).toBe(8)
})

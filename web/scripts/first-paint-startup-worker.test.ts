import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as cells from './first-paint-startup-cells.ts'
import { runStartupCapture, startupWorker } from './first-paint-startup-worker.ts'

it('clears duplicate request IDs and strips app log keys before saving results.json', async () => {
  const output = mkdtempSync(join(tmpdir(), 'fp1367-worker-'))
  const resultsPath = join(output, 'results.json')
  const id = '1af31bda-0c70-4282-80f0-7cf246be054e'
  const appLogIds = new Map([[1, id], [2, id]])
  const key = '/|unthrottled|warm'
  const attempt = {
    run: 1, validityFailures: [],
    proxyRequests: [1, 2].map((appLogKey) => ({ method: 'GET', timing: { upstreamStatus: 200, appLogKey } })),
  } as unknown as cells.StartupAttempt
  const prepareStartupFaultCells = cells.prepareStartupFaultCells
  const prepare = vi.spyOn(cells, 'prepareStartupFaultCells').mockImplementation(async (options) => {
    const prepared = await prepareStartupFaultCells(options)
    return {
      cells: prepared.cells.map((cell) => ({ ...cell, navigate: async () => attempt })),
      envelope: (rawCells) => {
        expect(appLogIds.size).toBe(0)
        return prepared.envelope(rawCells)
      },
    }
  })
  try {
    const readAppLogs = vi.fn(() => JSON.stringify({
      target: 'fukulow', fields: { event: 'http_completed' }, span: {
        name: 'http_request', method: 'GET', status: 200, request_id: id, duration_ms: 4.5,
      },
    }))
    await runStartupCapture({
      config: { fault: { kind: 'none' }, faultMode: 'first-only', arm: 'A' }, output, runsPerCell: 1,
      paths: [{ label: '/', path: '/' }], profiles: [{ label: 'unthrottled', rttMs: null, cdp: null }],
      proxy: { appLogIds },
    } as Parameters<typeof runStartupCapture>[0], resultsPath, {}, readAppLogs)

    expect(readAppLogs).toHaveBeenCalledOnce()
    const saved = readFileSync(resultsPath, 'utf8')
    expect(saved).not.toContain('appLogKey')
    expect(saved).not.toContain(id)
    expect(JSON.parse(saved).rawCells[key][0].proxyRequests).toEqual(Array.from({ length: 2 }, () => ({
      method: 'GET', timing: { upstreamStatus: 200, appHandler: { coverage: 'ambiguous' } },
    })))
  } finally {
    prepare.mockRestore()
    rmSync(output, { recursive: true, force: true })
  }
})

it('keeps IPC open for a final guard result after an interleaved worker stops accepting navigations', async () => {
  const output = mkdtempSync(join(tmpdir(), 'fp1367-worker-'))
  const module = new URL('./first-paint-startup-worker.ts', import.meta.url).href
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { runStartupCapture } from ${JSON.stringify(module)}
    await runStartupCapture({
      config: { mode: '--rehearsal', faultMode: 'first-only' },
      paths: [{ label: '/', path: '/' }], profiles: [{ label: 'unthrottled', cdp: null }],
      output: ${JSON.stringify(output)},
    }, '', {})
    await new Promise((resolve, reject) => process.send({ kind: 'invalid', failure: 'final browser check' },
      error => error ? reject(error) : resolve()))
  `], { env: { ...process.env, FIRST_PAINT_STARTUP_WORKER: '1' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const messages: unknown[] = []
  child.on('message', message => messages.push(message))
  const closed = once(child, 'close')
  try {
    const worker = startupWorker(child)
    await worker.ready
    expect(await worker.close()).toBe(0)
    expect(messages).toEqual([{ kind: 'ready' }, { kind: 'invalid', failure: 'final browser check' }])
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await closed
    rmSync(output, { recursive: true, force: true })
  }
})

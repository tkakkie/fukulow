import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { startupWorker } from './first-paint-startup-worker.ts'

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

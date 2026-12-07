import { open, type FileHandle } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { CDPSession } from '@playwright/test'

const categories = [
  'devtools.timeline', 'disabled-by-default-devtools.timeline', 'blink.user_timing',
  'loading', 'v8', 'v8.wasm', 'disabled-by-default-v8.gc', 'toplevel',
]

export async function startBrowserTrace(cdp: CDPSession, file: string) {
  await cdp.send('Tracing.start', { categories: categories.join(','), transferMode: 'ReturnAsStream' })
  return async () => {
    const abort = new AbortController()
    let target: FileHandle | undefined
    const complete = new Promise<{ stream?: string; dataLossOccurred: boolean }>(resolve => cdp.once('Tracing.tracingComplete', resolve))
    const finish = Promise.race([
      complete,
      delay(30_000, undefined, { signal: abort.signal }).then(() => { throw new Error('Chromium trace completion timed out') }),
    ])
    // Observe the deadline even if sending Tracing.end fails before it can be awaited.
    void finish.catch(() => {})
    let stream: string | undefined
    try {
      await cdp.send('Tracing.end')
      const data = await finish
      stream = data.stream
      if (!stream) throw new Error('Chromium trace did not return a stream')
      target = await open(file, 'wx')
      while (true) {
        const chunk = await cdp.send('IO.read', { handle: stream, size: 1 << 20 })
        await target.writeFile(Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8'))
        if (chunk.eof) return { file, dataLoss: data.dataLossOccurred }
      }
    } finally {
      abort.abort()
      try { await target?.close() } finally {
        if (stream) await cdp.send('IO.close', { handle: stream })
      }
    }
  }
}

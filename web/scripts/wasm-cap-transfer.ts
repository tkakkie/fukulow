// Read the observational transfer artifacts from CHECK_COMPOSE_TRANSFER_OUT.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type AssetBytes = { raw: number; br: number }
type ProxyTransfer = { wasm: AssetBytes; jsEntry: AssetBytes; total: { identity: number; brotli: number } }
type Capture = { image: string; proxies: Record<'caddy' | 'nginx', ProxyTransfer> }

export function summarizeTransfer(captures: Record<'P' | 'C' | 'U', Capture>) {
  return (['P', 'C', 'U'] as const).flatMap(arm => (['caddy', 'nginx'] as const).flatMap(proxy => {
    const measured = captures[arm].proxies[proxy]
    const parent = captures.P.proxies[proxy]
    return (['identity', 'brotli'] as const).map(encoding => {
      const length = encoding === 'identity' ? 'raw' : 'br'
      return {
        arm, image: captures[arm].image, proxy, encoding, wasmBytes: measured.wasm[length],
        jsEntryBytes: measured.jsEntry[length], wasmDeltaBytes: measured.wasm[length] - parent.wasm[length],
        totalDeltaBytes: measured.total[encoding] - parent.total[encoding],
      }
    })
  }))
}

if (import.meta.main) {
  const [directory, extra] = process.argv.slice(2)
  if (!directory || extra) throw new Error('Usage: wasm-cap-transfer.ts <directory with P.json, C.json, U.json>')
  const read = (arm: string): Capture => JSON.parse(readFileSync(join(directory, arm + '.json'), 'utf8'))
  console.log(JSON.stringify(summarizeTransfer({ P: read('P'), C: read('C'), U: read('U') }), null, 2))
}

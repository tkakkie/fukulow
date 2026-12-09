import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

export function readWasmBuildAsset(directory: string) {
  const assets = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.wasm'))
  if (assets.length !== 1) throw new Error(`Expected exactly one Wasm asset in ${directory}, found ${assets.length}`)

  const [asset] = assets
  if (!/^fukulow_client_core_bg(?:-[\w-]+)?\.wasm$/.test(asset.name)) {
    throw new Error(`Expected the fukulow_client_core_bg Wasm asset, found ${asset.name}`)
  }
  const path = join(asset.parentPath, asset.name)
  const wasm = readFileSync(path)
  return { name: asset.name, path, wasm, gzipBytes: gzipSync(wasm, { level: 6 }).length }
}

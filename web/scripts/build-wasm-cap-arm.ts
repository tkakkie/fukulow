// Usage: node web/scripts/build-wasm-cap-arm.ts <clean, instrumented P source dir> <new output dir>
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { readWasmBuildAsset } from '../../scripts/wasm-build-asset.mts'
import { makePadding, paddingModule, paddingPath, verifyPadding } from './wasm-cap-padding.ts'

export const CAP = 262_144
export const MIN = Math.ceil(CAP * 0.99)
const MAX_FUNCTIONS = 16_384

export function findPaddingSize(measure: (functions: number) => number) {
  let lower = { functions: 0, bytes: measure(0) }
  if (lower.bytes >= MIN) throw new Error('Unpadded Wasm is already at or above the target band')
  let upper: typeof lower | undefined
  const trials = [lower]
  let functions = 128
  for (let attempt = 0; attempt < 16; attempt++) {
    const trial = { functions, bytes: measure(functions) }
    trials.push(trial)
    if (trial.bytes >= MIN && trial.bytes <= CAP) return { ...trial, trials }
    const previous = lower
    if (trial.bytes < MIN) lower = trial
    else upper = trial

    const target = (MIN + CAP) / 2
    const high = upper ?? lower
    const low = upper ? lower : previous
    const estimate = high.bytes > low.bytes
      ? low.functions + (target - low.bytes) * (high.functions - low.functions) / (high.bytes - low.bytes)
      : functions * 2
    const ceiling = upper ? upper.functions - 1 : Math.min(MAX_FUNCTIONS, functions * 4)
    if (ceiling <= lower.functions) break
    functions = Math.max(lower.functions + 1, Math.min(ceiling, Math.round(estimate)))
  }
  throw new Error(`Could not reach ${MIN}–${CAP} B gzip-6: ${JSON.stringify(trials)}`)
}

function command(file: string, args: string[], cwd: string) {
  execFileSync(file, args, { cwd, stdio: ['ignore', 2, 2], env: {
    ...process.env, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
    RUSTUP_TOOLCHAIN: undefined, CARGO_TARGET_DIR: join(cwd, 'target'),
  } })
}

function build(source: string, output: string) {
  const node = readFileSync(join(source, '.node-version'), 'utf8').trim()
  if (process.versions.node !== node) throw new Error(`Run with the pinned Node ${node}`)
  if (existsSync(output)) throw new Error('Output directory must be new')
  if (existsSync(join(source, paddingPath))) throw new Error('P source already contains padding')
  const sourceCopy = mkdtempSync(join(tmpdir(), 'fukulow-wasm-cap-'))
  try {
    for (const path of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'deny.toml', 'api-types',
      'client-core', 'server', 'load/bot', 'contract/reactions', 'scripts/build-wasm.ts', 'web']) {
      cpSync(join(source, path), join(sourceCopy, path), {
        recursive: true,
        filter: (entry) => !['web/node_modules', 'web/dist', 'web/wasm', 'web/bundle-licenses.json'].some(
          excluded => entry === join(source, excluded),
        ) && !/^\.env(?:\.|$)/.test(entry.split('/').at(-1)!),
      })
    }
    command('npm', ['--prefix', 'web', 'ci'], sourceCopy)
    const padding = findPaddingSize((functions) => {
      if (functions) {
        if (!existsSync(join(sourceCopy, paddingPath))) appendFileSync(join(sourceCopy, 'client-core/src/lib.rs'), paddingModule)
        writeFileSync(join(sourceCopy, paddingPath), makePadding(functions))
      }
      command(process.execPath, ['scripts/build-wasm.ts'], sourceCopy)
      const asset = readWasmBuildAsset(join(sourceCopy, 'web/wasm'))
      verifyPadding(asset.wasm, functions)
      console.error(`Padding functions: ${functions}, gzip-6: ${asset.gzipBytes} B`)
      return asset.gzipBytes
    })
    command('npm', ['--prefix', 'web', 'run', 'build'], sourceCopy)
    const dist = join(sourceCopy, 'web/dist')
    const asset = readWasmBuildAsset(dist)
    verifyPadding(asset.wasm, padding.functions)
    if (asset.gzipBytes !== padding.bytes || !asset.wasm.equals(readWasmBuildAsset(join(sourceCopy, 'web/wasm')).wasm)) {
      throw new Error('Production bundle differs from the measured Wasm')
    }
    const record = {
      rawBytes: asset.wasm.length, gzip6Bytes: asset.gzipBytes,
      brotliBytes: statSync(asset.path + '.br').size, generationSeed: 1308, padding,
    }
    mkdirSync(output)
    cpSync(dist, join(output, 'dist'), { recursive: true })
    writeFileSync(join(output, 'sizes.json'), JSON.stringify(record, null, 2) + '\n')
    console.log(JSON.stringify(record))
  } finally {
    rmSync(sourceCopy, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [source, output, extra] = process.argv.slice(2)
  if (!source || !output || extra) throw new Error('Usage: build-wasm-cap-arm.ts <P source dir> <new output dir>')
  build(resolve(source), resolve(output))
}

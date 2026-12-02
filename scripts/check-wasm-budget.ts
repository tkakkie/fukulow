import { readWasmBuildAsset } from './wasm-build-asset.mts'
import budget from './wasm-budget.json' with { type: 'json' }

const directory = process.argv[2]
if (!directory) throw new Error('Usage: node scripts/check-wasm-budget.ts <build directory>')
const { gzipCapBytes } = budget
if (!Number.isSafeInteger(gzipCapBytes) || gzipCapBytes <= 0) throw new Error('Invalid Wasm gzip cap in scripts/wasm-budget.json')

const { name, wasm, gzipBytes } = readWasmBuildAsset(directory)
console.log(`${name}: ${wasm.length} B raw, ${gzipBytes} B gzip (level 6, cap ${gzipCapBytes} B)`)
if (gzipBytes > gzipCapBytes) {
  console.error(`Wasm exceeds the gzip cap by ${gzipBytes - gzipCapBytes} B`)
  process.exitCode = 1
}

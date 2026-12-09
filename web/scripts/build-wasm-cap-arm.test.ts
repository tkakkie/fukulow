import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { readWasmBuildAsset } from '../../scripts/wasm-build-asset.mts'
import { CAP, findPaddingSize, MIN } from './build-wasm-cap-arm.ts'
import { makePadding, verifyPadding } from './wasm-cap-padding.ts'

it('searches across the cap and accepts an endpoint of the allowed band', () => {
  const measure = (functions: number) => Math.min(CAP, MIN - 128 * 500 + functions * 500)
  expect(findPaddingSize(measure)).toMatchObject({ functions: 128, bytes: MIN })
  const result = findPaddingSize(functions => 192_330 + 720 * functions)
  expect(result.trials[1].bytes).toBeGreaterThan(CAP)
  expect(result.bytes).toBeGreaterThanOrEqual(MIN)
  expect(result.bytes).toBeLessThanOrEqual(CAP)
  expect(() => findPaddingSize(() => 192_330)).toThrow('Could not reach')
})

it('keeps padding deterministic and out of the production build', () => {
  const production = readWasmBuildAsset(fileURLToPath(new URL('../wasm', import.meta.url))).wasm
  expect(() => verifyPadding(production, 0)).not.toThrow()
  expect(() => verifyPadding(production, 1)).toThrow('found 0')

  // A minimal module with one exported, never-called () -> () function.
  const name = Buffer.from('wasm_cap_padding_0')
  const padded = Buffer.concat([
    Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, name.length + 4, 1, name.length]),
    name, Buffer.from([0, 0, 10, 4, 1, 2, 0, 11]),
  ])
  expect(() => verifyPadding(padded, 1)).not.toThrow()
  expect(() => verifyPadding(padded, 0)).toThrow('found 1')
  expect(makePadding(2)).toContain(makePadding(1))
})

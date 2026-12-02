import { expect, it, vi } from 'vitest'
import { WasmCore } from '../wasm/fukulow_client_core'
import { FIXTURE_GENERATION } from '../scripts/client-core-ids.ts'
import { assertTeardown, seedTeardownCore, TEARDOWN_INPUTS } from '../scripts/measure-wasm-teardown.ts'
import golden from './core-teardown.golden.json'
import { createCore } from './core-wasm'
import { record } from './protocol-test-helpers'

// Captured from WasmCore.prototype.step with the Wasm build of parent commit 1c2ffe08.
it.each(TEARDOWN_INPUTS)('preserves the parent wire patches and effects for %s', type => {
  const setup = seedTeardownCore(createCore, 2, (seq, channel) => ({
    ...record(seq, channel), history_generation: FIXTURE_GENERATION,
  }))
  const before = setup.core.get()
  const wire = vi.spyOn(WasmCore.prototype, 'step')
  try {
    assertTeardown(setup, type, setup.core.step({ type }), before)
    const raw = wire.mock.results[0].value
    expect(raw).toBe(golden[type])
    const { changedChannels, channels } = JSON.parse(raw)
    expect(changedChannels).toEqual(setup.ids)
    expect(Object.keys(channels)).toEqual([...setup.ids].sort())
  } finally {
    wire.mockRestore()
  }
})

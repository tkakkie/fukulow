import { expect, it, vi } from 'vitest'
import { fixtureUuid } from './client-core-ids.ts'
import { createValues } from './core-test-values.ts'

it('keeps aliases reversible without retaining identities already in canonical UUID form', () => {
  const { coreId, coreOutput } = createValues()
  const uuid = fixtureUuid('symbol')
  expect(coreId('symbol')).toBe(uuid)
  expect(coreOutput({ id: uuid })).toEqual({ id: 'symbol' })
  const record = vi.spyOn(Map.prototype, 'set')
  try {
    expect(coreId(uuid)).toBe(uuid)
    expect(coreId(fixtureUuid('unrelated'))).toBe(fixtureUuid('unrelated'))
    expect(record).not.toHaveBeenCalledWith(uuid, uuid)
    expect(record).not.toHaveBeenCalledWith(fixtureUuid('unrelated'), fixtureUuid('unrelated'))
  } finally {
    record.mockRestore()
  }
  expect(coreOutput({ id: uuid })).toEqual({ id: uuid })
  expect(coreId(uuid.toUpperCase())).toBe(uuid)
  expect(coreOutput({ id: uuid })).toEqual({ id: uuid.toUpperCase() })
})

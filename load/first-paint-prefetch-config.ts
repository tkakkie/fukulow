export type IntentCancel = 'move' | 'leave'
export type PrefetchControl = 'hover' | 'unknown' | 'fast-to-slow' | 'slow-to-fast'

export const PREFETCH_REQUIRE_AUTHOR_LOOKUP = false

export type PrefetchCell = {
  arm: 'before' | 'after'
  intentDelayMs: number
  intentCancel?: IntentCancel
  intentControl?: PrefetchControl
}

export function prefetchCell(env: NodeJS.ProcessEnv): PrefetchCell | undefined {
  const arm = env.FIRST_PAINT_PREFETCH
  if (arm === undefined) return
  if (arm !== 'before' && arm !== 'after') throw new Error('FIRST_PAINT_PREFETCH must be before or after')
  const intentControl = env.FIRST_PAINT_INTENT_CONTROL
  if (intentControl !== undefined && intentControl !== 'hover' && intentControl !== 'unknown' &&
    intentControl !== 'fast-to-slow' && intentControl !== 'slow-to-fast') throw new Error('Unknown first-visit control')
  const intentCancel = env.FIRST_PAINT_INTENT_CANCEL ?? (intentControl === 'hover' ? 'leave' : undefined)
  if (intentCancel !== undefined && intentCancel !== 'move' && intentCancel !== 'leave') throw new Error('Unknown intent cancellation')
  if (intentControl === 'hover' && intentCancel !== 'leave') throw new Error('Hover control ends by leaving the row')
  const rawLead = env.FIRST_PAINT_INTENT_DELAY_MS ?? '50'
  if (rawLead !== '50' && rawLead !== '100') throw new Error('Use a pre-registered pointer lead of 50 or 100 ms')
  const intentDelayMs = Number(rawLead)
  if (intentCancel && intentDelayMs !== 50) throw new Error('Cancel cells use a 50 ms lead')
  return { arm, intentDelayMs, intentCancel, intentControl }
}

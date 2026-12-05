// The Ubuntu runner and both gates consume this ordered matrix.
import { PREFETCH_REQUIRE_AUTHOR_LOOKUP, type IntentCancel, type PrefetchCell, type PrefetchControl } from './first-paint-prefetch-config.ts'

export type Arm = PrefetchCell['arm']
export type Phase = 'rehearsal' | 'formal'

const sampling = { runs: 10, warmups: 12 } as const
export const phases = {
  rehearsal: sampling,
  formal: sampling,
} as const

type CellOptions = {
  rtt: 0 | 80 | 250
  lead: 50 | 100
  cancel?: IntentCancel
  control?: PrefetchControl
}

export type Cell = CellOptions & {
  id: string
  purpose: 'primary' | 'reference' | 'control'
  armOrder: readonly [Arm, Arm]
}

const rtts = [0, 80, 250] as const
const cancels = ['move', 'leave'] as const

const options: readonly CellOptions[] = [
  ...rtts.map(rtt => ({ rtt, lead: 50 }) as const),
  ...rtts.map(rtt => ({ rtt, lead: 100 }) as const),
  ...rtts.flatMap(rtt => cancels.map(cancel => ({ rtt, lead: 50, cancel }) as const)),
  ...rtts.map(rtt => ({ rtt, lead: 50, control: 'unknown' }) as const),
  ...rtts.flatMap(rtt => cancels.map(cancel => ({ rtt, lead: 50, cancel, control: 'unknown' }) as const)),
  ...rtts.map(rtt => ({ rtt, lead: 50, cancel: 'leave', control: 'hover' }) as const),
  { rtt: 0, lead: 50, control: 'slow-to-fast' },
  { rtt: 80, lead: 50, control: 'fast-to-slow' },
  { rtt: 250, lead: 50, control: 'fast-to-slow' },
]

export const cells: readonly Cell[] = options.map((options, index) => ({
  ...options,
  id: ['rtt' + options.rtt, 'd' + options.lead, options.cancel, options.control].filter(Boolean).join('-'),
  purpose: options.control ? 'control' : options.lead === 100 ? 'reference' : 'primary',
  armOrder: index % 2 === 0 ? ['before', 'after'] : ['after', 'before'],
}))

export function cellInvocations(phase: Phase) {
  const { runs, warmups } = phases[phase]
  return cells.flatMap(cell => cell.armOrder.map(arm => ({
    cell, arm,
    directory: `${cell.id}-${arm}`,
    env: {
      FIRST_PAINT_SCENARIO: 'channel-first-visit',
      FIRST_PAINT_PREFETCH: arm,
      FIRST_PAINT_RTT_MS: String(cell.rtt),
      FIRST_PAINT_INTENT_DELAY_MS: String(cell.lead),
      FIRST_PAINT_INTENT_CANCEL: cell.cancel,
      FIRST_PAINT_INTENT_CONTROL: cell.control,
      FIRST_PAINT_RUNS: String(runs),
      FIRST_PAINT_WARMUP: String(warmups),
      FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP: String(PREFETCH_REQUIRE_AUTHOR_LOOKUP),
    },
  })))
}

if (import.meta.main) {
  const phase = process.argv[2]
  if (process.argv.length !== 3 || (phase !== 'rehearsal' && phase !== 'formal')) {
    console.error('Usage: node load/first-paint-1343-cells.ts rehearsal|formal')
    process.exitCode = 1
  } else {
    console.log(JSON.stringify(cellInvocations(phase), null, 2))
  }
}

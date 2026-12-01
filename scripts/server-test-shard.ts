import { execFileSync } from 'node:child_process'

// #1275: Tests with CI medians of at least 20 seconds at bdf77824.
// Each of the four longest tests has its own shard.
export const pins = [
  [
    ['fukulow-client-core::differential', 'recorded_fixtures_and_seeded_sequences_match_every_step'],
    ['fukulow-server', 'messages::tests::unread::a3_oracle::projection::topic_pages_equal_the_prefix_query_after_every_random_step_seed_2'],
  ],
  [
    ['fukulow-server', 'messages::tests::unread::a3_oracle::projection::topic_pages_equal_the_prefix_query_after_every_random_step'],
    ['fukulow-server', 'realtime::tests::contract::delivery_contract_scenarios'],
    ['fukulow-server', 'realtime::tests::watermark::repeated_send_transaction_timeouts_clear_residue_and_preserve_other_organization_progress'],
  ],
  [
    ['fukulow-server', 'messages::tests::topics::page_plans::topic_pages_bound_message_and_topic_buffers_in_both_plan_modes'],
    ['fukulow-server', 'messages::tests::unread::a3_oracle::projection::topic_pages_equal_the_prefix_query_after_every_random_step_seed_1'],
  ],
  [
    ['fukulow-server', 'messages::tests::receipts::purge::purge_resumes_discovery_after_probe_timeout'],
    ['fukulow-server', 'messages::tests::unread::roles::unread_all_roles_visibility_grants_and_access_changes_match_positions'],
  ],
  [],
  [],
] as const

export function escapeMatcher(value: string): string {
  return value.replace(/[\\),]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
}

type Pin = (typeof pins)[number][number]

function pinFilter([binary, name]: Pin): string {
  return `(binary_id(=${escapeMatcher(binary)}) & test(=${escapeMatcher(name)}))`
}

export type NextestList = {
  'rust-suites': Record<string, { testcases: Record<string, { 'filter-match': { status: string } }> }>
}

// Split by the first character after the final colon (or the start of an unqualified name).
// Local nextest timings with Postgres balance these buckets after accounting for the pins.
// Shard 6 owns every other or empty suffix.
const initials = ['dilv', 'cnu', 'agq', 'emow', 'bfs']

export function shardFilters(shard: number): { listFilter: string; runFilter: string } {
  if (!Number.isInteger(shard) || shard < 1 || shard > pins.length) throw new Error(`Expected shard 1–${pins.length}`)

  const letters = initials[shard - 1]
  const suffix = letters ? `[${letters}][^:]*` : `(?:[^${initials.join('')}:][^:]*)?`
  const bucket = `test(/(?:^|:)${suffix}$/)`
  const allPins = pins.flat().map(pinFilter).join(' | ')
  const ownPins = pins[shard - 1].map(pinFilter).join(' | ')
  const remainder = `(${bucket} - (${allPins}))`
  return {
    listFilter: `${bucket} | (${allPins})`,
    runFilter: ownPins ? `${remainder} | (${ownPins})` : remainder,
  }
}

export function validateListing(shard: number, { 'rust-suites': suites }: NextestList): void {
  const allPins = pins.flat()
  for (const [binary, name] of allPins) {
    if (suites[binary]?.testcases[name]?.['filter-match'].status !== 'matches')
      throw new Error(`Pinned test is missing or not runnable: ${binary}::${name}`)
  }
  // The list filter includes the shard bucket and all pins, so any extra match is a remainder test.
  const matched = Object.values(suites).flatMap((suite) => Object.values(suite.testcases))
    .filter((test) => test['filter-match'].status === 'matches').length
  if (matched === allPins.length) throw new Error(`Nextest listed no remainder tests for shard ${shard}`)
}

if (import.meta.main) {
  const shard = Number(process.argv[2])
  const { listFilter, runFilter } = shardFilters(shard)
  const listing = execFileSync('cargo', [
    'nextest', 'list', '--locked', '--features', 'fukulow-client-core/wasm', '--message-format', 'json', '-E', listFilter,
  ], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'inherit'] })
  validateListing(shard, JSON.parse(listing) as NextestList)
  process.stdout.write(runFilter)
}

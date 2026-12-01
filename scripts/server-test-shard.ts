import { execFileSync } from 'node:child_process'

// #1275: Tests with CI medians of at least 20 seconds at bdf77824.
// Each of the four longest tests has its own shard.
const pins = [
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
].map((tests) => tests.map(([binary, name]) => `(${binaryFilter(binary)} & ${testFilter(name)})`))

function binaryFilter(binary: string): string {
  return `binary_id(=${escapeMatcher(binary)})`
}

function testFilter(name: string): string {
  return `test(=${escapeMatcher(name)})`
}

function escapeMatcher(value: string): string {
  return value.replace(/[\\),]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
}

type NextestList = {
  'rust-suites': Record<string, { testcases: Record<string, { 'filter-match': { status: string } }> }>
}

const shard = Number(process.argv[2])
if (!Number.isInteger(shard) || shard < 1 || shard > pins.length) throw new Error(`Expected shard 1–${pins.length}`)

// Slice only the remainder, then join it with the pins so nextest schedules both in one pool.
const listing = execFileSync('cargo', [
  'nextest', 'list', '--locked', '--features', 'fukulow-client-core/wasm', '--message-format', 'json',
  '--partition', `slice:${shard}/${pins.length}`, '-E', `all() - (${pins.flat().join(' | ')})`,
], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'inherit'] })
const { 'rust-suites': suites } = JSON.parse(listing) as NextestList
const remainder = Object.entries(suites).flatMap(([binary, suite]) => {
  const tests = Object.entries(suite.testcases)
    .filter(([, test]) => test['filter-match'].status === 'matches')
    .map(([name]) => testFilter(name))
  return tests.length ? [`(${binaryFilter(binary)} & (${tests.join(' | ')}))`] : []
})
if (!remainder.length) throw new Error(`Nextest listed no remainder tests for shard ${shard}`)
process.stdout.write([...pins[shard - 1], ...remainder].join(' | '))

import assert from 'node:assert/strict'
import test from 'node:test'
import { escapeMatcher, pins, shardFilters, validateListing, type NextestList } from './server-test-shard.ts'

const allPins = pins.flat()

function listing(entries: readonly (readonly [string, string])[]): NextestList {
  const suites: NextestList['rust-suites'] = {}
  for (const [binary, name] of entries) {
    const suite = (suites[binary] ??= { testcases: {} })
    suite.testcases[name] = { 'filter-match': { status: 'matches' } }
  }
  return { 'rust-suites': suites }
}

test('escapes filterset matcher delimiters and control characters', () => {
  assert.equal(escapeMatcher('name),\\\n\r\t'), 'name\\)\\,\\\\\\n\\r\\t')
})

test('rejects shards outside the matrix or without an integer index', () => {
  for (const shard of [0, 7, 1.5, NaN]) {
    assert.throws(() => shardFilters(shard), /Expected shard 1–6/)
  }
})

test('keeps the nine long tests on their original four shards', () => {
  assert.deepEqual(pins.map((shard) => shard.map(([, name]) => name.split('::').at(-1))), [
    ['recorded_fixtures_and_seeded_sequences_match_every_step', 'topic_pages_equal_the_prefix_query_after_every_random_step_seed_2'],
    ['topic_pages_equal_the_prefix_query_after_every_random_step', 'delivery_contract_scenarios',
      'repeated_send_transaction_timeouts_clear_residue_and_preserve_other_organization_progress'],
    ['topic_pages_bound_message_and_topic_buffers_in_both_plan_modes', 'topic_pages_equal_the_prefix_query_after_every_random_step_seed_1'],
    ['purge_resumes_discovery_after_probe_timeout', 'unread_all_roles_visibility_grants_and_access_changes_match_positions'],
    [],
    [],
  ])
})

test('rejects a listing with only pins and skipped tests', () => {
  const listed = listing([...allPins, ['synthetic', 'skipped']])
  assert.doesNotThrow(() => validateListing(1, listed))
  listed['rust-suites'].synthetic.testcases.skipped['filter-match'].status = 'mismatch'
  assert.throws(() => validateListing(1, listed), /no remainder tests for shard 1/)
})

test('identifies a pin that is absent or no longer runnable', () => {
  const [binary, name] = pins[3][0]
  const listed = listing([...allPins, ['synthetic', 'added_test'], ['other-binary', name]])
  const tests = listed['rust-suites'][binary].testcases
  const message = `Pinned test is missing or not runnable: ${binary}::${name}`
  tests[name]['filter-match'].status = 'mismatch'
  assert.throws(() => validateListing(1, listed), { message })
  delete tests[name]
  assert.throws(() => validateListing(1, listed), { message })
})

// Evaluate the emitted run filter's regex bucket and exact binary/name selectors.
function matchesFilter(filter: string, binary: string, name: string): boolean {
  const parts = /^\(test\(\/(.+)\/\) - \((.+?)\)\)(?: \| \((\(binary_id.+)\))?$/.exec(filter)
  assert.ok(parts, filter)
  const [, regex, excluded, included] = parts
  const identity = `(binary_id(=${escapeMatcher(binary)}) & test(=${escapeMatcher(name)}))`
  return (new RegExp(regex, 'u').test(name) && !excluded.split(' | ').includes(identity))
    || (included?.split(' | ').includes(identity) ?? false)
}

test('selects every runnable test exactly once and keeps pins on their shards', () => {
  const cases = Array.from({ length: 128 }, (_, code) => `module::${String.fromCharCode(code)}_added`)
  cases.push('', 'module::', 'a', 'm\n', 'module::é_test', 'module::🦉', 'module::b:peace')
  const listed = listing([
    ...allPins,
    ...cases.map((name) => ['synthetic', name] as const),
    ['synthetic', pins[0][0][1]],
  ])
  const filters = pins.map((_, index) => shardFilters(index + 1).runFilter)
  for (const [binary, suite] of Object.entries(listed['rust-suites'])) {
    for (const name of Object.keys(suite.testcases)) {
      const selected = filters.flatMap((filter, index) => matchesFilter(filter, binary, name) ? [index + 1] : [])
      assert.equal(selected.length, 1, JSON.stringify({ binary, name, selected }))
      const pinned = pins.findIndex((group) => group.some(([id, pinnedName]) => id === binary && pinnedName === name))
      if (pinned !== -1) assert.deepEqual(selected, [pinned + 1], name)
    }
  }
})

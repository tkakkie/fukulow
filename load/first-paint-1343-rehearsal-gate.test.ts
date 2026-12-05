import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { check1343Rehearsal } from './first-paint-1343-rehearsal-gate.ts'
import { writeResults } from './first-paint-1343-test-fixture.ts'

test('rehearsal requires every arm, the rehearsal counts and rev-2 cancel capture', t => {
  const directory = mkdtempSync(join(tmpdir(), 'fp1343-rehearsal-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeResults(directory, 'rehearsal')
  assert.deepEqual(check1343Rehearsal(directory), [])
  rmSync(join(directory, 'rtt250-d50-fast-to-slow-after', 'results.json'))
  assert.match(check1343Rehearsal(directory).join('\n'), /rtt250-d50-fast-to-slow-after: .*ENOENT/)
  writeResults(directory, 'rehearsal', ({ directory }, result, samples) => {
    if (directory === 'rtt0-d50-before') result.scenarioWarmupRunsPerProfile = 2
    if (directory === 'rtt80-d50-move-after') delete samples[0].cancelledFirstPageCalls
  })
  const failures = check1343Rehearsal(directory)
  assert.equal(failures.length, 2)
  assert.match(failures[0], /Expected 10 recorded runs and 12 warm-ups/)
  assert.match(failures[1], /raw run 1 has invalid capture data/)
})

test('rehearsal rejects the old lookup requirement in either or both arms', t => {
  const directory = mkdtempSync(join(tmpdir(), 'fp1343-rehearsal-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const badArms of [['before'], ['after'], ['before', 'after']]) {
    writeResults(directory, 'rehearsal', ({ cell, arm }, result) => {
      if (cell.id === 'rtt0-d50' && badArms.includes(arm)) result.scenarioOptions.requireAuthorLookup = true
    })
    assert.deepEqual(check1343Rehearsal(directory), badArms.map(arm =>
      `rtt0-d50-${arm}: Result 1: channel-first-visit prefetch requires requireAuthorLookup=false`))
  }
})

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { writeRecord } from '../web/scripts/wasm-cap-pilot/artifacts.ts'
import { runPilotBlocks } from '../web/scripts/wasm-cap-pilot/blocks.ts'
import { wrongMaskExit } from '../web/scripts/wasm-cap-pilot/placement.ts'
import { pilotPlan } from '../web/scripts/wasm-cap-pilot/plan.ts'
import { externalReasons, parseCompetition, type Reject } from '../web/scripts/wasm-cap-pilot/validity.ts'

const utc = '2026-12-04T00:00:00.000Z'
const window = { start: { monoMs: 5_000, utc }, end: { monoMs: 28_000, utc } }
const competition = (cpu: number, monoMs: number) => ({ cpu, monoMs, utc, evidence: 'scheduler saw an unrelated PID' })

test('competing evidence must be contemporaneous on a reserved CPU and telemetry checks bracket both edges', () => {
  const ticks = [0, 15_000, 29_000]
  assert.deepEqual(externalReasons(window, ticks, [competition(7, 18_000), competition(2, 28_001)]), [])
  assert.deepEqual(externalReasons(window, ticks, [competition(2, 28_000)]).map(item => item.reason), ['competing-job'])
  assert.deepEqual(externalReasons(window, [0, 15_001, 29_000], []).map(item => item.reason), ['telemetry-gap'])
  assert.deepEqual(externalReasons(window, [4_000, 15_000, 30_001], []).map(item => item.reason), ['telemetry-gap'])
  assert.deepEqual(externalReasons(window, [], []).map(item => item.reason), ['telemetry-gap'])
})

test('a short block requires usable telemetry on both sides of its window', () => {
  const short = { start: window.start, end: { monoMs: 14_000, utc } }
  assert.deepEqual(externalReasons(short, [0, 15_000], []), [])
  assert.deepEqual(externalReasons(short, [], []).map(item => item.reason), ['telemetry-gap'])
  assert.deepEqual(externalReasons(short, [0, 10_000], []).map(item => item.reason), ['telemetry-gap'])
  assert.deepEqual(externalReasons(short, [10_000, 15_000], []).map(item => item.reason), ['telemetry-gap'])
})

test('malformed or partial external log entries fail closed', () => {
  assert.deepEqual(parseCompetition(JSON.stringify(competition(2, 5_000)) + '\n'), [competition(2, 5_000)])
  assert.throws(() => parseCompetition(JSON.stringify(competition(2, 5_000))), /Incomplete/)
  assert.throws(() => parseCompetition(JSON.stringify(competition(16, 5_000)) + '\n'), /Invalid/)
  assert.throws(() => parseCompetition('{"cpu":2,"monoMs":"5000"}\n'), /Invalid/)
})

const observer = (reasons: Reject[][] = []) => ({
  condition: async () => {}, watch: () => () => {}, boundary: () => ({ temperature: 40, monoMs: 0, usable: true }),
  reasons: () => reasons.shift() ?? [],
})

test('a rejection reruns the whole block in the same order with fresh directories', async () => {
  const out = mkdtempSync(join(tmpdir(), 'pilot-block-'))
  const called: string[] = []
  try {
    const retained = await runPilotBlocks(out, pilotPlan().slice(0, 1), observer(), async (dir, unit) => {
      called.push(unit.lane)
      if (called.length === 3) {
        writeRecord(join(dir, 'wrong-mask.json'), { evidence: 'effective process mask differs' })
        return { code: wrongMaskExit, signal: null }
      }
      return { code: 0, signal: null }
    })
    assert.deepEqual(called, ['X', 'Y', 'Y', 'X', 'Y', 'Y', 'X'])
    assert.deepEqual(retained, ['paint-1-attempt-2'])
    const rows = readFileSync(join(out, 'attempts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const rejected = rows.find(row => row.event === 'rejected')
    assert.equal(rejected.replacement, 'paint-1-attempt-2')
    assert.equal(rejected.reasons[0].reason, 'wrong-cpu-mask')
    assert.ok(rejected.end.monoMs >= rejected.start.monoMs)
  } finally { rmSync(out, { recursive: true, force: true }) }
})

test('pilot stops after its single replacement budget and stops immediately on a worker failure', async () => {
  const out = mkdtempSync(join(tmpdir(), 'pilot-limit-'))
  const second = mkdtempSync(join(tmpdir(), 'pilot-error-'))
  try {
    const reason: Reject = { reason: 'telemetry-gap', evidence: '16001 ms' }
    const plan = pilotPlan().slice(0, 2)
    let count = 0
    await assert.rejects(runPilotBlocks(out, plan, observer([[reason], [], [reason]]), async () => {
      count++
      return { code: 0, signal: null }
    }), /replacement limit/)
    assert.equal(count, 12)
    const log = readFileSync(join(out, 'attempts.jsonl'), 'utf8')
    assert.match(log, /"replacement":"paint-1-attempt-2"/)
    assert.match(log, /"replacement":null/)
    assert.doesNotMatch(log, /paint-2-attempt-2/)
    await assert.rejects(runPilotBlocks(second, plan, observer(), async () => ({ code: 1, signal: null })), /unit 1 exited 1/)
    assert.doesNotMatch(readFileSync(join(second, 'attempts.jsonl'), 'utf8'), /"event":"rejected"/)
  } finally {
    rmSync(out, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
})

test('a complete block is retained regardless of trial latency or GC observations', async () => {
  const out = mkdtempSync(join(tmpdir(), 'pilot-keep-'))
  try {
    const receive = pilotPlan().filter(block => block.kind === 'receive').slice(0, 1)
    const retained = await runPilotBlocks(out, receive, observer(), async dir => {
      writeRecord(join(dir, 'trials.jsonl'), { elapsedUs: 10_000_000, gcObserved: true })
      return { code: 0, signal: null }
    })
    assert.deepEqual(retained, ['receive-1-attempt-1'])
  } finally { rmSync(out, { recursive: true, force: true }) }
})

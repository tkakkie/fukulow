import assert from 'node:assert/strict'
import test from 'node:test'
import { sleepUnits, timerServices, updateUnits } from '../harness-core/host-record.ts'
import { readSealed, verifyProvenance, type Seal } from './gate.ts'
import { sha256 } from './pins.ts'
import { arms, rehearsalLabel, schedule, source, type Mode } from './plan.ts'

function evidence(mode: Mode) {
  const pin = (arm: typeof arms[number], digit: string) => ({
    id: `sha256:${digit.repeat(64)}`, revision: source[arm], tree: 'c'.repeat(40), dockerfile: 'd'.repeat(64), argv: [],
  })
  const label = mode === 'rehearsal' ? rehearsalLabel : 'FORMAL'
  const pins = { harness: 'e'.repeat(40), images: { parent: pin('parent', 'a'), fix: pin('fix', 'b') } }
  const session = 'session'
  const job = `fp1487-${mode}`
  const interruptedCleanup = mode === 'rehearsal' ? 'fp1487-a1c2e3a4-b5c6-47d8-90e1-f2a3b4c5d6e7-parent' : undefined
  const seal: Seal = { mode, label, pins, session, job, interruptedCleanup, workloadLabel: '', provenanceDigest: '', attemptDigest: '' }
  const host = {
    at: '2026-12-09T00:00:00Z', platform: 'linux', logicalCpus: 1, governors: { performance: [0] },
    ac: [{ online: true }], snapHold: 'absent',
    updateUnits: [...updateUnits, ...timerServices].map(unit => ({ unit, enabled: 'disabled', active: 'inactive' })),
    sleepUnits: sleepUnits.map(unit => ({ unit, enabled: 'masked', active: 'inactive' })),
  }
  const rows: Record<string, unknown>[] = [
    { mode, label, pins: structuredClone(pins), session, job },
    { before: host },
    ...(interruptedCleanup ? [{ interruptedCleanup }] : []),
    ...schedule(mode).map(({ round }) => ({ round, cleanup: 'confirmed' })),
    { after: structuredClone(host), arms },
  ]
  return { seal, rows }
}

function verify(seal: Seal, rows: Record<string, unknown>[]) {
  // Recompute the digest so the semantic checks must reject malformed evidence.
  const text = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  verifyProvenance(seal, readSealed(text, sha256(text)))
}

for (const mode of ['rehearsal', 'formal'] as const) {
  test(`${mode} gate accepts complete provenance`, () => {
    const { seal, rows } = evidence(mode)
    verify(seal, rows)
  })

  test(`${mode} gate rejects the other mode's label`, () => {
    const { seal, rows } = evidence(mode)
    seal.label = rows[0].label = mode === 'formal' ? rehearsalLabel : 'FORMAL'
    assert.throws(() => verify(seal, rows), /Unexpected run label/)
  })
}

for (const arm of arms) {
  test(`gate rejects a sealed revision mismatch for ${arm}`, () => {
    const { seal, rows } = evidence('formal')
    seal.pins.images[arm].revision = '0'.repeat(40)
    rows[0].pins = seal.pins
    assert.throws(() => verify(seal, rows), new RegExp(`Image pin mismatch for ${arm}`))
  })
}

test('gate rejects malformed or duplicate image IDs', () => {
  const { seal, rows } = evidence('formal')
  seal.pins.images.fix.id = 'latest'
  assert.throws(() => verify(seal, rows), /Image pin mismatch for fix/)
  seal.pins.images.fix.id = seal.pins.images.parent.id
  assert.throws(() => verify(seal, rows), /Image pins mismatch/)
})

test('gate rejects provenance pins that disagree with the seal', () => {
  const { seal, rows } = evidence('formal')
  seal.pins.images.fix.id = `sha256:${'f'.repeat(64)}`
  assert.throws(() => verify(seal, rows), /Provenance header does not match/)
})

for (const marker of ['before', 'after'] as const) {
  test(`gate rejects missing or invalid ${marker} host provenance`, () => {
    const { seal, rows } = evidence('formal')
    assert.throws(() => verify(seal, rows.filter(row => !(marker in row))), new RegExp(`${marker} host provenance`))
    const host = rows.find(row => marker in row)![marker] as { ac: { online: boolean }[] }
    host.ac = [{ online: false }]
    assert.throws(() => verify(seal, rows), new RegExp(`${marker} host provenance`))
  })
}

test('gate requires exactly one confirmed cleanup for each planned round', () => {
  const { seal, rows } = evidence('formal')
  const firstCleanup = rows.findIndex(row => 'cleanup' in row)
  assert.throws(() => verify(seal, rows.filter((_, index) => index !== firstCleanup)), /round cleanup provenance/)
  rows[firstCleanup].round = 1
  assert.throws(() => verify(seal, rows), /round cleanup provenance/)
  rows[firstCleanup] = { round: 0, cleanup: 'failed' }
  assert.throws(() => verify(seal, rows), /round cleanup provenance/)
})

test('gate requires matching interruption cleanup for rehearsal only', () => {
  const rehearsal = evidence('rehearsal')
  const [interruption] = rehearsal.rows.splice(2, 1)
  assert.throws(() => verify(rehearsal.seal, rehearsal.rows), /interruption cleanup provenance/)
  rehearsal.rows.splice(2, 0, { interruptedCleanup: 'fp1487-f1c2e3a4-b5c6-47d8-90e1-f2a3b4c5d6e7-parent' })
  assert.throws(() => verify(rehearsal.seal, rehearsal.rows), /interruption cleanup provenance/)
  const formal = evidence('formal')
  formal.rows.splice(2, 0, interruption)
  assert.throws(() => verify(formal.seal, formal.rows), /interruption cleanup provenance/)
})

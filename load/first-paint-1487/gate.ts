import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { STARTUP_SERVICES } from '../../web/scripts/first-paint-startup-plan.ts'
import { measurementSlice, sets796 } from '../harness-core/frequency-layout.ts'
import { linuxViolations, type HostRecord } from '../harness-core/host-record.ts'
import type { Session } from '../launcher/launcher.ts'
import { selectPairs } from './attempts.ts'
import { judge, type Pair } from './judge.ts'
import { harnessSha, verifyImagePins, type Pins } from './pins.ts'
import { arms, rehearsalLabel, schedule, type Mode } from './plan.ts'
import type { Attempt, Slot } from './rounds.ts'
import { validWorkload } from './stack.ts'
import { readSealed } from '../harness-core/sealed-jsonl.ts'

export { readSealed } from '../harness-core/sealed-jsonl.ts'

export type Seal = {
  mode: Mode; label: string; pins: Pins; attemptDigest: string; provenanceDigest: string
  session: string; job: string; workloadLabel: string; interruptedCleanup?: string
}
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
type ProvenanceRow = Record<string, unknown>
const slotKey = ({ round, cell, stage, pair, attempt, arm }: Slot | ProvenanceRow) =>
  JSON.stringify([round, cell, stage, pair, attempt, arm])

function verifyStackRows(seal: Seal, rows: ProvenanceRow[]) {
  const stacks = rows.filter(row => 'containers' in row || 'upstream' in row || 'proxy' in row || 'project' in row || 'chromium' in row)
  const take = (round: number, arm: string, cell?: string) => {
    const index = stacks.findIndex(row => row.round === round && row.arm === arm && row.cell === cell)
    if (index === -1) throw new Error(`Missing stack provenance for round ${round}, ${arm}, ${cell ?? 'setup'}`)
    return stacks.splice(index, 1)[0]
  }
  const projects = new Set<string>()
  const loopback = (origin: unknown) => typeof origin === 'string' && /^https:\/\/localhost:[1-9]\d{0,4}$/.test(origin) &&
    Number(origin.split(':').at(-1)) <= 65_535
  for (const { round, cells } of schedule(seal.mode)) {
    const origins = new Set<unknown>()
    for (const arm of arms) {
      const { project, proxy, chromium, containers, upstream } = take(round, arm)
      const services = containers as Record<string, { id?: string; image?: string }> | undefined
      if (typeof project !== 'string' || !new RegExp(`^fp1487-[a-f0-9-]{36}-${arm}$`).test(project) ||
          projects.has(project) || !loopback(proxy) || !loopback(upstream) || proxy === upstream ||
          origins.has(proxy) || origins.has(upstream) || typeof chromium !== 'string' || !chromium ||
          !STARTUP_SERVICES.every(service => {
            const container = services?.[service]
            return typeof container?.id === 'string' && /^[a-f0-9]{12,64}$/.test(container.id) &&
              typeof container.image === 'string' && /^sha256:[a-f0-9]{64}$/.test(container.image)
          }) || services?.app.image !== seal.pins.images[arm].id || services?.migrate.image !== seal.pins.images[arm].id) {
        throw new Error(`Invalid stack provenance for round ${round}, ${arm}`)
      }
      projects.add(project)
      origins.add(proxy)
      origins.add(upstream)
      for (const cell of cells) {
        const row = take(round, arm, cell.id)
        if (!isDeepStrictEqual(row, { round, arm, cell: cell.id, containers, upstream })) {
          throw new Error(`Inconsistent stack provenance for round ${round}, ${arm}, ${cell.id}`)
        }
      }
    }
  }
  if (stacks.length) throw new Error('Unexpected or duplicate stack provenance')
}

function verifyPlacementRows(rows: ProvenanceRow[], attempts: Attempt[]) {
  const eligible = new Map(attempts.filter(attempt => attempt.evidence || attempt.failure?.phase === 'capture')
    .map(attempt => [slotKey(attempt), attempt]))
  const slice = `/${measurementSlice}`
  for (const row of rows.filter(row => 'placement' in row)) {
    const key = slotKey(row)
    const placement = row.placement
    if (!eligible.delete(key) || !Array.isArray(placement) || !placement.some(process => process?.type === 'browser') ||
        !placement.every(process => process && typeof process.type === 'string' &&
          Number.isSafeInteger(process.pid) && process.pid > 0 &&
          typeof process.cgroup === 'string' && process.cgroup.startsWith(slice + '/') &&
          !process.cgroup.split('/').some((part: string) => part === '.' || part === '..') &&
          typeof process.cpusetCgroup === 'string' && (process.cpusetCgroup === slice || process.cpusetCgroup.startsWith(slice + '/')) &&
          (process.cgroup === process.cpusetCgroup || process.cgroup.startsWith(process.cpusetCgroup + '/')) &&
          isDeepStrictEqual(process.affinity, sets796.client) && isDeepStrictEqual(process.cpuset, sets796.client))) {
      throw new Error(`Invalid or duplicate Chromium placement provenance for ${key}`)
    }
  }
  // A capture can fail before the placement callback runs.
  for (const [key, attempt] of eligible) {
    if (attempt.evidence) throw new Error(`Missing Chromium placement provenance for ${key}`)
  }
}

export function verifyProvenance(seal: Seal, rows: ProvenanceRow[], attempts: Attempt[]) {
  verifyImagePins(seal.pins.images)
  const { mode, label, pins, session, job, interruptedCleanup } = seal
  if (label !== (mode === 'rehearsal' ? rehearsalLabel : 'FORMAL')) throw new Error('Unexpected run label')
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('Malformed provenance row')
  const [header, before] = rows
  const after = rows.at(-1)
  const expected = { mode, label, pins, session, job }
  if (!header || !Object.entries(expected).every(([key, value]) => isDeepStrictEqual(header[key], value))) {
    throw new Error('Provenance header does not match the seal')
  }
  for (const [key, row] of [['before', before], ['after', after]] as const) {
    const host = row?.[key] as HostRecord | undefined
    if (!host || host.platform !== 'linux' || !Number.isSafeInteger(host.logicalCpus) ||
        typeof host.at !== 'string' || !Number.isFinite(Date.parse(host.at)) ||
        !Array.isArray(host.updateUnits) || !Array.isArray(host.sleepUnits) || linuxViolations(host).length ||
        rows.filter(entry => key in entry).length !== 1) throw new Error(`Missing or invalid ${key} host provenance`)
  }
  if (!isDeepStrictEqual(after?.arms, arms)) throw new Error('Unexpected after provenance arms')
  const cleanup = rows.filter(row => 'cleanup' in row)
  const expectedCleanup = schedule(mode).map(({ round }) => ({ round, cleanup: 'confirmed' }))
  if (!isDeepStrictEqual(cleanup, expectedCleanup)) throw new Error('Missing or invalid round cleanup provenance')
  const interruptions = rows.filter(row => 'interruptedCleanup' in row)
  if (mode === 'rehearsal' ?
      typeof interruptedCleanup !== 'string' || !/^fp1487-[a-f0-9-]{36}-parent$/.test(interruptedCleanup) ||
      !isDeepStrictEqual(interruptions, [{ interruptedCleanup }]) || rows[2] !== interruptions[0] :
      interruptedCleanup !== undefined || interruptions.length) throw new Error('Missing or invalid interruption cleanup provenance')
  verifyStackRows(seal, rows)
  verifyPlacementRows(rows, attempts)
}

export function verifyAnchors(pairs: Pair[]) {
  for (const { cell, readings: { parent, fix } } of pairs) {
    const affected = cell.startsWith('channel-2/')
    const initialListLate = cell.endsWith('/list-delayed') || cell.endsWith('/superseded')
    if (fix.opening !== 'correct' || (!affected || cell.endsWith('/list-first')) && parent.opening !== 'correct' ||
        (affected && initialListLate && (parent.opening !== 'bottom' || parent.correctPositionMs !== null))) {
      throw new Error(`Rehearsal did not prove anchor discrimination for ${cell}`)
    }
  }
}

function assess(output: string, chain: string, mode: Mode) {
  const seal: Seal = json(join(output, 'seal.json'))
  const session: Session = json(join(chain, 'session.json'))
  if (seal.mode !== mode || seal.pins.harness !== harnessSha() || session.id !== seal.session ||
      session.outcome !== 'done' || session.hostBusy !== 'released' || session.workloadProblems.length ||
      session.jobs.length !== 1 || session.jobs[0].name !== seal.job || session.jobs[0].exit !== 0 ||
      session.jobs[0].out !== output || !validWorkload(seal.workloadLabel) ||
      session.jobs[0].workloadLabel !== seal.workloadLabel) throw new Error('Run has no matching clean launcher completion')
  const attempts: Attempt[] = readSealed(readFileSync(join(output, 'attempts.jsonl'), 'utf8'), seal.attemptDigest)
  verifyProvenance(seal, readSealed(readFileSync(join(output, 'provenance.jsonl'), 'utf8'), seal.provenanceDigest), attempts)
  const pairs = selectPairs(mode, attempts)
  if (mode === 'rehearsal') verifyAnchors(pairs)
  return { seal, result: judge(mode, pairs) }
}

export function requirePassingGate(file: string, pins: Pins) {
  const record = json(file)
  if (record.passed !== true || record.mode !== 'rehearsal' || !isDeepStrictEqual(record.pins, pins)) {
    throw new Error('Formal requires a passing rehearsal gate at these harness and image pins')
  }
  const { seal } = assess(resolve(record.output), resolve(record.chain), 'rehearsal')
  if (!isDeepStrictEqual(record, { passed: true, output: record.output, chain: record.chain, ...seal })) {
    throw new Error('Rehearsal gate does not match the sealed run')
  }
}

if (import.meta.main) {
  const [option, out, chainDir, extra] = process.argv.slice(2)
  if ((option !== '--rehearsal' && option !== '--formal') || !out || !chainDir || extra) {
    throw new Error('Usage: gate.ts --rehearsal|--formal <output directory> <launcher chain directory>')
  }
  const mode = option === '--rehearsal' ? 'rehearsal' : 'formal'
  const output = resolve(out)
  const chain = resolve(chainDir)
  const { seal, result } = assess(output, chain, mode)
  writeFileSync(join(output, 'report.json'), JSON.stringify({ ...result, label: seal.label }, null, 2) + '\n', { flag: 'wx' })
  if (mode === 'rehearsal') {
    writeFileSync(join(output, 'gate.json'), JSON.stringify({ passed: true, output, chain, ...seal }, null, 2) + '\n', { flag: 'wx' })
  }
  console.log(mode === 'rehearsal' ? `${seal.label} | gate passed` : result.verdict)
}

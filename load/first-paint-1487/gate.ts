import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Session } from '../launcher/launcher.ts'
import { selectPairs } from './attempts.ts'
import { judge, type Pair } from './judge.ts'
import { harnessSha, sha256, type Pins } from './pins.ts'
import { rehearsalLabel, type Mode } from './plan.ts'
import type { Attempt } from './rounds.ts'
import { validWorkload } from './stack.ts'

export type Seal = {
  mode: Mode; label: string; pins: Pins; attemptDigest: string; provenanceDigest: string
  session: string; job: string; workloadLabel: string; interruptedCleanup?: string
}
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
export function readSealed(text: string, digest: string) {
  if (sha256(text) !== digest) throw new Error('Incomplete or tampered run evidence')
  return text.trimEnd().split('\n').map(line => JSON.parse(line))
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
  readSealed(readFileSync(join(output, 'provenance.jsonl'), 'utf8'), seal.provenanceDigest)
  const attempts: Attempt[] = readSealed(readFileSync(join(output, 'attempts.jsonl'), 'utf8'), seal.attemptDigest)
  const pairs = selectPairs(mode, attempts)
  if (mode === 'rehearsal') {
    if (seal.label !== rehearsalLabel || !seal.interruptedCleanup) throw new Error('Missing rehearsal or interruption check evidence')
    verifyAnchors(pairs)
  }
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

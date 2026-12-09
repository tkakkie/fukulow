import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { startupHostGuard } from '../../web/scripts/first-paint-startup-host.ts'
import { hostRecord, linuxViolations } from '../harness-core/host-record.ts'
import { arms, rehearsalLabel } from './plan.ts'
import { harnessSha, readPins, sha256, ubuntuDocker } from './pins.ts'
import { requirePassingGate, type Seal } from './gate.ts'
import { checkInterruptedCleanup } from './interruption.ts'
import { runRounds } from './rounds.ts'
import { root, validWorkload } from './stack.ts'

if (import.meta.main) {
  const [option, out, pinFile, gate, extra] = process.argv.slice(2)
  if (!out || !pinFile || extra || (option !== '--rehearsal' && option !== '--formal') ||
      ((option === '--formal') !== !!gate)) {
    throw new Error('Usage: run.ts --rehearsal <new output directory> <pins.json> | --formal <new output directory> <pins.json> <gate.json>')
  }
  const mode = option === '--rehearsal' ? 'rehearsal' : 'formal'
  const label = mode === 'rehearsal' ? rehearsalLabel : 'FORMAL'
  const docker = ubuntuDocker()
  if (process.versions.node !== readFileSync(join(root, '.node-version'), 'utf8').trim()) throw new Error('Node version mismatch')
  const pins = readPins(pinFile, harnessSha())
  if (gate) requirePassingGate(gate, pins)
  const images = { parent: pins.images.parent.id, fix: pins.images.fix.id }
  const { FUKULOW_HOST_BUSY: busy, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session,
    FUKULOW_1487_WORKLOAD: workloadLabel } = process.env
  if (!busy || !job || !session || !validWorkload(workloadLabel)) throw new Error('Start through load/launch.ts with the generated queue')
  const lock = readFileSync(busy, 'utf8')
  const projects = new Set<string>()
  const host = await startupHostGuard('linux', { projects: () => [...projects], workloadLabel })
  const output = resolve(out)
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => stop.abort())
  const guard = () => {
    if (readFileSync(busy, 'utf8') !== lock) throw new Error('HOST-BUSY ownership changed')
    const failures = host.failures(projects.size > 0)
    if (failures.length) throw new Error(failures.join(', '))
  }
  guard()
  mkdirSync(output, { mode: 0o700 })
  const evidence = join(output, 'attempts.jsonl')
  const provenance = join(output, 'provenance.jsonl')
  const record = (data: object) => appendFileSync(provenance, JSON.stringify(data) + '\n')
  console.log(label)
  record({ mode, label, pins, host: host.host, docker, node: process.versions.node, session, job })
  try {
    const before = hostRecord(output)
    const violations = linuxViolations(before)
    if (violations.length) throw new Error(violations.join(', '))
    record({ before })
    const quiet = performance.now() + 180_000
    while (performance.now() < quiet) {
      guard()
      await pause(Math.min(5_000, quiet - performance.now()), undefined, { signal: stop.signal })
    }
    const interruptedCleanup = mode === 'rehearsal' ? await checkInterruptedCleanup(images.parent, output, projects, stop.signal, workloadLabel) : undefined
    if (interruptedCleanup) record({ interruptedCleanup })
    await runRounds({ mode, images, output, signal: stop.signal, projects, workloadLabel, guard, stackRecord: record,
      save: attempt => appendFileSync(evidence, JSON.stringify(attempt) + '\n'),
    })
    stop.signal.throwIfAborted()
    guard()
    if (projects.size || harnessSha() !== pins.harness) throw new Error('Run cleanup or harness provenance unconfirmed')
    readPins(pinFile, pins.harness)
    const after = hostRecord(output)
    const late = linuxViolations(after)
    if (late.length) throw new Error(late.join(', '))
    record({ after, arms })
    const seal: Seal = { mode, pins, label, session, job, workloadLabel, interruptedCleanup,
      attemptDigest: sha256(readFileSync(evidence)), provenanceDigest: sha256(readFileSync(provenance)) }
    writeFileSync(join(output, 'seal.json'), JSON.stringify(seal, null, 2) + '\n', { flag: 'wx' })
  } finally {
    if (projects.size) {
      // A failed teardown must prevent the launcher from releasing this claim.
      const fd = openSync(busy, 'r+')
      try {
        if (readFileSync(fd, 'utf8') === lock) writeFileSync(fd, `Cleanup unconfirmed for ${[...projects].join(', ')}\n`)
      } finally {
        closeSync(fd)
      }
    }
  }
}

import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { describe, it, type TestContext } from 'node:test'

const launch = fileURLToPath(new URL('../launch.ts', import.meta.url))
const supervisor = fileURLToPath(new URL('./startup-supervisor.ts', import.meta.url))
const smokeMatrix = new URL('../../web/scripts/first-paint-startup-smoke-matrix.ts', import.meta.url).href
const smokeCapture = new URL('../../web/scripts/first-paint-startup-smoke-capture.ts', import.meta.url).href
const owner = '12345678-1234-1234-1234-123456789abc'
const commit = '123456789abcdef'

function fixture(t: TestContext, scenario: 'clean' | 'late' | 'stalled' | 'linux' | 'killed' | 'term') {
  const root = mkdtempSync(join(tmpdir(), 'fp1367-launch-'))
  const bin = join(root, 'bin')
  const chainDir = join(root, 'chain')
  const hostBusy = join(root, 'HOST-BUSY')
  const out = join(root, 'output')
  const teardown = join(chainDir, 'matrix-teardown')
  const status = join(teardown, 'status.json')
  const matrixProcess = join(root, 'matrix-process.json')
  const argv = ['node', 'web/scripts/first-paint-startup-matrix.ts', 'config.json',
    ...(scenario === 'term' ? ['--preflight-smoke', 'hold'] : ['--rehearsal'])]
  for (const directory of [bin, chainDir, join(root, 'web/scripts')]) mkdirSync(directory, { recursive: true })
  const put = (path: string, body: string) => writeFileSync(join(root, path), body)
  const script = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 })
  symlinkSync(process.execPath, join(bin, 'node'))
  put('.node-version', process.versions.node)
  put('config.json', JSON.stringify({ out }))
  put('gate.ts', `
    import { readFileSync, writeFileSync } from 'node:fs'
    writeFileSync('gate-claim', readFileSync(process.env.FUKULOW_HOST_BUSY, 'utf8'))
  `)
  if (scenario === 'term') put('smoke-runner.mjs', `
    import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { runStartupSmokeCapture } from ${JSON.stringify(smokeCapture)}
    export const startupHostGuard = () => ({ failures: () => [] })
    export const recordStartupScope = () => {}
    export const startupProjects = () => ({})
    export const startupCellRunner = ({ attemptRoot }) => ({ async runSmoke(_cell, mode) {
      writeFileSync('matrix-process.tmp', JSON.stringify({ matrix: process.pid }))
      renameSync('matrix-process.tmp', 'matrix-process.json')
      const capture = join(attemptRoot, 'capture')
      mkdirSync(capture)
      await runStartupSmokeCapture(mode, capture, [{ smoke: () => ({ reachedTimeline: true, fcpMs: 1, documentStatus: 200 }) }])
    } })
  `)
  put(argv[1], scenario === 'term' ? `
    import { registerHooks } from 'node:module'
    const mocked = ['./first-paint-startup-host.ts', './first-paint-startup-scope-receipt.ts', './first-paint-startup-run-cell.ts']
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL === ${JSON.stringify(smokeMatrix)} && mocked.includes(specifier)) {
        return { url: new URL('../../smoke-runner.mjs', import.meta.url).href, shortCircuit: true }
      }
      return next(specifier, context)
    } })
    Object.defineProperty(process, 'platform', { value: 'linux' })
    const { runStartupSmokeMatrix } = await import(${JSON.stringify(smokeMatrix)})
    const out = process.env.FUKULOW_STARTUP_OUTPUT
    await runStartupSmokeMatrix(out, 'hold', () => ({ hostGuard: 'linux', out, images: {} }), () => ({ id: 'fixture' }))
  ` : `
    import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
    import { setTimeout as sleep } from 'node:timers/promises'
    const [config, mode] = process.argv.slice(2)
    const { out } = JSON.parse(readFileSync(config, 'utf8'))
    if (mode !== '--rehearsal' || out !== process.env.FUKULOW_STARTUP_OUTPUT) throw Error('wrong matrix argv or output')
    mkdirSync(out)
    writeFileSync(out + '/matrix.json', JSON.stringify({ outcome: 'COMPLETE', owner: process.env.FUKULOW_LAUNCH_SESSION }))
    ${scenario === 'killed' ? `writeFileSync('matrix-process.tmp', JSON.stringify({ matrix: process.pid, supervisor: process.ppid }))
    renameSync('matrix-process.tmp', 'matrix-process.json')` : ''}
    ${scenario === 'late' || scenario === 'killed' ? 'await sleep(120_000)' : ''}
  `)
  put('host.mjs', `
    import os from 'node:os'
    import { syncBuiltinESMExports } from 'node:module'
    os.loadavg = () => [0, 0, 0]
    ${scenario === 'linux' ? "Object.defineProperty(process, 'platform', { value: 'linux' })"
      : "os.platform = () => 'darwin'"}
    syncBuiltinESMExports()
  `)
  script('git', `case "$1" in rev-parse) echo ${commit};; status) ;; *) exit 1;; esac`)
  script('pmset', "echo 'Now drawing from AC Power'")
  script('ps', 'if [ "$1" != -Ao ]; then exec /bin/ps "$@"; fi')
  if (process.platform !== 'darwin') script('caffeinate', 'shift; exec "$@"')
  script('systemd-run', `
    printf '%s\\n' "$@" > scope-argv
    while [ "$1" != -- ]; do shift; done
    shift
    exec "$@"
  `)
  script('taskset', 'shift 2; exec "$@"')
  script('docker', `
    case "$*" in
      "context inspect --format {{.Endpoints.docker.Host}}") echo unix:///fixture.sock;;
      "version --format {{.Server.Version}}") echo fixture;;
      "info --format {{.NCPU}}") echo 1;;
      "ps -q"|"ps -a --format {{.ID}} {{.State}}") ;;
      "ps -aq --no-trunc --filter label=io.fukulow.first-paint-startup-owner="*)
        if [ ! -f cleanup-pid ]; then
          echo "$PPID" > cleanup-pid.tmp
          mv cleanup-pid.tmp cleanup-pid
        fi;;
      "network ls -q --no-trunc --filter label=io.fukulow.first-paint-startup-owner="*) ;;
      "volume ls -q --filter label=io.fukulow.first-paint-startup-owner="*)
        if [ -f late-volume ]; then echo late-volume; fi;;
      "volume rm late-volume") mv late-volume removed-volume;;
      *) echo "unexpected fixture docker arguments: $*" >&2; exit 1;;
    esac
  `)
  const env = { PATH: `${bin}:/usr/bin:/bin`, DOCKER_CONFIG: root, LANG: 'C', TZ: 'UTC' }
  put('queue.json', JSON.stringify({ name: 'startup-smoke', chainDir, hostBusy, jobs: [{
    name: 'matrix', issue: 1367, go: { quote: 'isolated launcher test', date: '2026-12-09' },
    worktree: root, commit, command: argv, gate: ['node', 'gate.ts'], out, minFreeGiB: 0,
  }] }))

  let child: ChildProcess | undefined
  let stoppedPid: number | undefined
  t.after(() => {
    const matrix = existsSync(matrixProcess) ? JSON.parse(readFileSync(matrixProcess, 'utf8')).matrix as number : undefined
    for (const pid of [matrix, stoppedPid, child?.exitCode === null && child.signalCode === null ? child.pid : undefined]) {
      if (pid) try { process.kill(pid, 'SIGKILL') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    rmSync(root, { recursive: true, force: true })
  })
  function start(entry: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
    child = spawn(process.execPath, [entry, ...args], {
      cwd: root, env: { ...env, ...extra, NODE_OPTIONS: `--import=${join(root, 'host.mjs')}` },
      stdio: ['ignore', 'pipe', 'pipe', ...(entry === supervisor ? ['ipc' as const] : [])],
    })
    let stdout = ''
    let stderr = ''
    child.stdout!.on('data', chunk => { stdout += chunk })
    child.stderr!.on('data', chunk => { stderr += chunk })
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      child!.once('error', reject)
      child!.once('close', code => resolve({ code, stdout, stderr }))
    })
    return { child, done }
  }
  return { root, chainDir, hostBusy, out, teardown, status, argv, put, start, matrixProcess,
    stopSupervisor(pid: number) {
      assert.ok(Number.isSafeInteger(pid) && pid > 1, 'Expected a supervisor PID')
      process.kill(pid, 'SIGSTOP')
      stoppedPid = pid
    },
    supervisorExited() { stoppedPid = undefined },
    launch: () => start(launch, ['--queue', 'queue.json']) }
}

async function waitForFile(path: string, diagnostic: () => string) {
  const deadline = performance.now() + 10_000
  while (!existsSync(path)) {
    if (performance.now() >= deadline) assert.fail(diagnostic())
    await sleep(25)
  }
}

describe('supervised startup CLI', { concurrency: true }, () => {
  it('startup queue reaches its gate and matrix with its own claim, then releases it', { timeout: 85_000 }, async t => {
    const f = fixture(t, 'clean')
    const result = await f.launch().done
    assert.equal(result.code, 0, result.stderr || result.stdout)
    const status = JSON.parse(readFileSync(f.status, 'utf8'))
    assert.equal(status.confirmed, true)
    assert.match(readFileSync(join(f.root, 'gate-claim'), 'utf8'), new RegExp(status.owner))
    assert.equal(JSON.parse(readFileSync(join(f.out, 'matrix.json'), 'utf8')).owner, status.owner)
    assert.equal(existsSync(f.hostBusy), false)
  })

  it('the Linux supervisor scopes the documented queue argv and starts the matrix', { timeout: 65_000 }, async t => {
    const f = fixture(t, 'linux')
    mkdirSync(f.teardown)
    f.put('HOST-BUSY', 'Linux fixture claim')
    const result = await f.start(supervisor, [f.out, 'Linux fixture claim', ...f.argv], {
      FUKULOW_HOST_BUSY: f.hostBusy, FUKULOW_LAUNCH_SESSION: owner, FUKULOW_STARTUP_TEARDOWN: f.teardown,
    }).done
    assert.equal(result.code, 0, result.stdout + result.stderr)
    const argv = readFileSync(join(f.root, 'scope-argv'), 'utf8').trimEnd().split('\n')
    assert.deepEqual(argv, ['--scope', '--quiet', '--collect', '--no-ask-password',
      '--slice=fukulow796.slice',
      `--unit=fukulow668-fp1367-${owner}.scope`, '--property=AllowedCPUs=1,3,5,9,11,13', '--',
      'taskset', '-c', '1,3,5,9,11,13', ...f.argv])
    assert.equal(JSON.parse(readFileSync(join(f.out, 'matrix.json'), 'utf8')).owner, owner)
  })

  it('launcher keeps its claim until startup teardown removes a late Docker volume', { timeout: 85_000 }, async t => {
    const f = fixture(t, 'late')
    const { child, done } = f.launch()
    const matrix = join(f.out, 'matrix.json')
    await waitForFile(matrix, () => readFileSync(join(f.chainDir, 'chain.log'), 'utf8'))
    child.kill('SIGTERM')
    await waitForFile(join(f.root, 'cleanup-pid'), () => readFileSync(join(f.chainDir, 'chain.log'), 'utf8'))
    // Simulate a Docker request completing near the end of the 35-second settling window.
    await sleep(33_000)
    assert.equal(existsSync(f.hostBusy), true)
    f.put('late-volume', '')
    const result = await done
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.equal(existsSync(join(f.root, 'removed-volume')), true, result.stdout + result.stderr)
    assert.equal(JSON.parse(readFileSync(f.status, 'utf8')).confirmed, true)
    assert.equal(JSON.parse(readFileSync(matrix, 'utf8')).outcome, 'INVALID')
    assert.equal(existsSync(f.hostBusy), false)
  })

  it('launcher SIGTERM invalidates the held smoke matrix with its teardown owner', { timeout: 85_000 }, async t => {
    const f = fixture(t, 'term')
    const { child, done } = f.launch()
    await waitForFile(join(f.out, 'capture', 'smoke-capture.json'), () => readFileSync(join(f.chainDir, 'chain.log'), 'utf8'))
    assert.equal(child.kill('SIGTERM'), true)
    const result = await done
    assert.equal(result.code, 3, result.stdout + result.stderr)
    const status = JSON.parse(readFileSync(f.status, 'utf8'))
    assert.equal(status.confirmed, true)
    assert.deepEqual(JSON.parse(readFileSync(join(f.out, 'matrix.json'), 'utf8')), {
      mode: '--preflight-smoke', smoke: 'hold', sampling: false, outcome: 'INVALID', failure: 'SIGTERM', owner: status.owner,
    })
    assert.equal(existsSync(f.hostBusy), false)
  })

  it('launcher escalates a stalled startup supervisor to SIGKILL and retains its claim', { timeout: 105_000 }, async t => {
    const f = fixture(t, 'stalled')
    const { child, done } = f.launch()
    const receipt = join(f.root, 'cleanup-pid')
    await waitForFile(receipt, () => readFileSync(join(f.chainDir, 'chain.log'), 'utf8'))
    const pid = Number(readFileSync(receipt, 'utf8'))
    f.stopSupervisor(pid)
    child.kill('SIGTERM')
    const result = await done
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.match(readFileSync(join(f.chainDir, 'chain.log'), 'utf8'), /after SIGTERM; SIGKILL/)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    f.supervisorExited()
    assert.equal(JSON.parse(readFileSync(f.status, 'utf8')).confirmed, false)
    assert.equal(existsSync(f.hostBusy), true)
  })

  it('launcher keeps the exact claim when only the supervisor is killed and the matrix survives without Docker resources',
    { timeout: 45_000 }, async t => {
      const { chainDir, hostBusy, launch, matrixProcess, status } = fixture(t, 'killed')
      const { done } = launch()
      const log = join(chainDir, 'chain.log')
      await waitForFile(matrixProcess, () => readFileSync(log, 'utf8'))
      await waitForFile(status, () => readFileSync(log, 'utf8'))
      const { matrix, supervisor } = JSON.parse(readFileSync(matrixProcess, 'utf8'))
      const claim = readFileSync(hostBusy, 'utf8')
      process.kill(supervisor, 'SIGKILL')

      const result = await done
      assert.equal(result.code, 3, result.stdout + result.stderr)
      assert.throws(() => process.kill(supervisor, 0), { code: 'ESRCH' })
      assert.equal(process.kill(-matrix, 0), true)
      assert.deepEqual(JSON.parse(readFileSync(status, 'utf8')), {
        owner: JSON.parse(readFileSync(join(chainDir, 'session.json'), 'utf8')).id,
        confirmed: false, reason: `matrix group ${matrix} started; teardown is pending`,
      })
      assert.match(readFileSync(log, 'utf8'), /HOST-BUSY kept:.*startup supervisor teardown unconfirmed/)
      assert.equal(readFileSync(hostBusy, 'utf8'), claim)
    })
})

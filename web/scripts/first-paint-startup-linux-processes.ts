import { readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { basename } from 'node:path'
import { parseProcessStat } from '../../load/reactions-629/linux-process-cpu.ts'

const directWorkers = ['cargo', 'rustc', 'agy', 'claude', 'npm', 'npm-cli.js', 'npx', 'vitest', 'playwright']
const vanished = (code?: string) => code === 'ENOENT' || code === 'ESRCH'
const isNode = (name: string) => /^(node|nodejs|MainThread)$/.test(name)
const PF_IO_WORKER = 0x00000010
const PF_KTHREAD = 0x00200000
const composeOptionsWithValue = new Set([
  '--ansi', '--env-file', '-f', '--file', '--parallel', '--profile',
  '--progress', '--project-directory', '-p', '--project-name',
])

function composeBuild(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('-')) return arg === 'build'
    if (composeOptionsWithValue.has(arg)) i++
  }
  return false
}

export function startupLinuxWorker(exe: string, argv: string[], comm: string) {
  const name = basename(exe)
  const entry = basename(argv[0] ?? '')
  const args = argv.slice(1).join(' ')
  const names = [name, entry, comm]
  if (names.includes('claude') && argv.length === 2 && argv[1] === '--chrome-native-host') return
  const direct = names.find(n => directWorkers.includes(n))
  if (direct) return direct
  if ((names.includes('codex') && argv.slice(1).includes('exec')) ||
      (names.some(isNode) && /(?:@openai\/codex|\/codex\.js\b).*\sexec(?:\s|$)/.test(args))) return 'codex exec'
  if (names.some(isNode)) {
    if (/\b(npm|npx)-cli\.js\b/.test(args)) return 'npm'
    if (/\bvitest\b/.test(args) || /^(npm|npx) (?:run |exec )?vitest\b/.test(argv[0])) return 'vitest'
    if (/playwright(?:\.js|\/cli\.js)?\s+test\b|@playwright\/test/.test(args)) return 'playwright test'
  }
  // npm can replace argv with its process title and rename comm independently of the node binary.
  if (/^(npm|npx)(?: |$)/.test(argv[0])) return 'npm'
  if ([exe, ...argv].some(value => value.includes('/argon-agy/'))) return 'agy'
  if ((names.includes('docker') && (argv[1] === 'build' ||
      (argv[1] === 'buildx' && argv[2] === 'build') ||
      (argv[1] === 'compose' && composeBuild(argv.slice(2))))) ||
      (names.includes('docker-buildx') && argv[1] === 'build') ||
      (names.includes('docker-compose') && composeBuild(argv.slice(1)))) return 'docker build'
}

const io = {
  list: () => readdirSync('/proc'),
  read: (path: string) => readFileSync(path, 'utf8'),
  exe: (path: string) => readlinkSync(path),
}

export function linuxForeignWorkers(self: number, requireLauncher = false, proc = io) {
  const rows = new Map<number, ReturnType<typeof parseProcessStat> & { exe: string; argv: string[] }>()
  for (const id of proc.list().filter(name => /^\d+$/.test(name))) {
    const base = `/proc/${id}`
    try {
      const raw = proc.read(`${base}/stat`)
      const row = parseProcessStat(raw)
      const [state, , , , , , flags] = raw.slice(raw.lastIndexOf(') ') + 2).split(' ')
      if (state === 'Z' || state === 'X' || (Number(flags) & (PF_KTHREAD | PF_IO_WORKER))) continue
      let exe = ''
      try {
        exe = String(proc.exe(`${base}/exe`)).replace(/ \(deleted\)$/, '')
      } catch (error) {
        // Linux denies this symlink for other users. Their NUL-delimited cmdline remains readable.
        const code = (error as NodeJS.ErrnoException).code
        if (!vanished(code) && code !== 'EACCES' && code !== 'EPERM') throw error
      }
      let cmdline: string | undefined
      try {
        cmdline = proc.read(`${base}/cmdline`)
      } catch (error) {
        if (!vanished((error as NodeJS.ErrnoException).code)) throw error
      }
      const after = proc.read(`${base}/stat`)
      if (parseProcessStat(after).start !== row.start || /\) [ZX] /.test(after.slice(after.lastIndexOf(') ')))) continue
      if (cmdline === undefined) throw new Error(`Process ${id} arguments unavailable`)
      const argv = cmdline ? cmdline.replace(/\0$/, '').split('\0') : []
      rows.set(row.pid, { ...row, exe, argv })
    } catch (error) {
      if (!vanished((error as NodeJS.ErrnoException).code)) throw error
    }
  }
  if (!rows.has(self)) throw new Error('Process scan could not read its own PID')
  if (!rows.has(1)) throw new Error('Process scan could not read PID 1')
  function ancestry(pid: number) {
    const visited = new Set<number>()
    for (let row = rows.get(pid); row && !visited.has(row.pid); ) {
      visited.add(row.pid)
      const parent = rows.get(row.parent)
      row = parent && parent.start <= row.start ? parent : undefined
    }
    return visited
  }
  const launcher = [...ancestry(self)].find(pid => {
    const row = rows.get(pid)!
    const queue = row.argv[2] ?? ''
    return isNode(basename(row.exe || row.argv[0] || '')) && /(^|\/)load\/launch\.ts$/.test(row.argv[1] ?? '') &&
      (queue === '--queue' || queue.startsWith('--queue='))
  })
  if (requireLauncher && launcher === undefined) throw new Error('Linux matrix must be a child of load/launch.ts')
  const roots = [self, ...(launcher === undefined ? [] : [launcher])]
  return [...rows.values()].flatMap(({ pid, exe, argv, command }) => {
    const worker = startupLinuxWorker(exe, argv, command)
    return worker && !roots.some(root => ancestry(pid).has(root)) ? [`${worker} (pid ${pid})`] : []
  })
}

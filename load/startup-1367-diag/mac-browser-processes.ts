import { execFileSync } from 'node:child_process'
import type { readBrowserReceipt } from './ownership.ts'

export function macProcesses() {
  const rows = execFileSync('ps', ['-ww', '-x', '-o', 'pid=,pgid=,state=,lstart=,args='], {
    encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  }).split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line)
    return m && !/^[ZX]/.test(m[3]) ? [{ pid: Number(m[1]), group: Number(m[2]), started: m[4], args: m[5] }] : []
  })
  if (!rows.some(row => row.pid === process.pid)) throw new Error('macOS process inventory is unreadable')
  return rows
}

type MacProcess = ReturnType<typeof macProcesses>[number]
export function macBrowserGroup(rows: MacProcess[], receipt: ReturnType<typeof readBrowserReceipt>, marker: string) {
  const { pid, started, executable } = receipt
  const birth = Date.parse(`${started} UTC`)
  if (!Number.isFinite(birth) || !executable) throw new Error(`Missing Chromium launch identity for group ${pid}`)
  const members = rows.filter(row => row.group === pid)
  const leader = rows.find(row => row.pid === pid)
  if (leader) {
    // One inventory supplies both the identity and membership, even if the leader exits afterwards.
    if (leader.group !== pid || leader.started !== started || !leader.args.split(/\s+/).includes(marker)) return []
    return members
  }
  if (!members.length) return []
  // Chromium strips the run marker from helpers. A live group keeps its PGID after its leader exits.
  if (members.some(row => row.args.startsWith(`${executable} --type=`) && Date.parse(`${row.started} UTC`) >= birth)) {
    return members
  }
  return []
}

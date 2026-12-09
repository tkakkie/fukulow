import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { docker, root } from './docker.ts'

const git = (...args: string[]) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 ** 2 })
export const imageId = /^sha256:[a-f0-9]{64}$/
export const harnessSha = (clean = true) => {
  if (clean && git('status', '--porcelain', '--untracked-files=all').length) throw new Error('Pinned harness checkout must be clean')
  return git('rev-parse', 'HEAD').toString().trim()
}

export function ubuntuDocker() {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !/^ID=ubuntu$/m.test(readFileSync('/etc/os-release', 'utf8'))) {
    throw new Error('#1487 rehearsal and formal require x86-64 Ubuntu')
  }
  if (process.env.DOCKER_HOST && process.env.DOCKER_CONTEXT) throw new Error('Ambiguous Docker endpoint')
  const endpoint = process.env.DOCKER_HOST || docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
  const info = docker(['info', '--format', '{{.CgroupDriver}} {{.CgroupVersion}} {{.OperatingSystem}} {{json .SecurityOptions}}'])
  if (!/^unix:\/\/\/(var\/)?run\/docker\.sock$/.test(endpoint) || !/^systemd 2 Ubuntu\b/.test(info) || /rootless/i.test(info)) {
    throw new Error('Expected local rootful Ubuntu Docker with systemd cgroup v2')
  }
  return info
}

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { arms, source, type Arm } from './plan.ts'
import { docker, root } from './stack.ts'

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 ** 2 })
const revisionLabel = 'org.opencontainers.image.revision'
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

function inputs(arm: Arm) {
  const revision = source[arm]
  return {
    revision, tree: git('rev-parse', `${revision}^{tree}`).toString().trim(),
    dockerfile: sha256(git('show', `${revision}:Dockerfile`)),
    argv: ['build', '--platform', 'linux/amd64', '--target', 'release', '--label', `${revisionLabel}=${revision}`,
      '--tag', `fukulow-1487:${revision}`, '-'],
  }
}

function verifyImage(arm: Arm, id: string) {
  if (!imageId.test(id)) throw new Error(`Invalid image ID for ${arm}`)
  const format = '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}'
  if (docker(['image', 'inspect', '--format', format, id]) !== `${id} linux/amd64 ${source[arm]}`) {
    throw new Error(`Image ID, platform or revision mismatch for ${arm}`)
  }
}

type Pin = ReturnType<typeof inputs> & { id: string }
export type Pins = { harness: string; images: Record<Arm, Pin> }

export function verifyImagePins(images: Pins['images']) {
  if (!images || Object.keys(images).length !== arms.length || images.parent?.id === images.fix?.id) {
    throw new Error('Image pins mismatch')
  }
  for (const arm of arms) {
    const pin = images[arm]
    if (pin?.revision !== source[arm] || typeof pin.id !== 'string' || !imageId.test(pin.id)) {
      throw new Error(`Image pin mismatch for ${arm}`)
    }
  }
}

export function readPins(file: string, harness: string): Pins {
  const pins = JSON.parse(readFileSync(file, 'utf8')) as Pins
  if (pins.harness !== harness) throw new Error('Image pins mismatch')
  verifyImagePins(pins.images)
  for (const arm of arms) {
    const { id, ...build } = pins.images[arm]
    if (!isDeepStrictEqual(build, inputs(arm))) throw new Error(`Build inputs mismatch for ${arm}`)
    verifyImage(arm, id)
  }
  return pins
}

if (import.meta.main) {
  const [command, output, busy, extra] = process.argv.slice(2)
  if (command !== '--build' || !output || !busy || extra) throw new Error('Usage: pins.ts --build <new pins.json> <HOST-BUSY>')
  ubuntuDocker()
  if (lstatSync(output, { throwIfNoEntry: false })) throw new Error('Image pins already exist')
  const harness = harnessSha()
  const images = {} as Record<Arm, Pin>
  for (const arm of arms) {
    if (lstatSync(busy, { throwIfNoEntry: false })) throw new Error('HOST-BUSY exists')
    const build = inputs(arm)
    execFileSync('docker', build.argv, { cwd: root, input: git('archive', build.revision), stdio: ['pipe', 'inherit', 'inherit'],
      env: { ...process.env, DOCKER_BUILDKIT: '1' } })
    const id = docker(['image', 'inspect', '--format', '{{.Id}}', `fukulow-1487:${build.revision}`])
    verifyImage(arm, id)
    images[arm] = { ...build, id }
  }
  writeFileSync(output, JSON.stringify({ harness, images } satisfies Pins, null, 2) + '\n', { flag: 'wx' })
}

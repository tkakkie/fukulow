import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { readWasmBuildAsset } from '../../scripts/wasm-build-asset.mts'
import { verifyPadding } from './wasm-cap-padding.ts'

const core = 'web/src/core-wasm.ts'
export type Pins = { P: string; C: string; U: string }
export type Images = Record<keyof Pins, { image: string; id: string; sha: string }>

export function imageId(image: string, sha: string) {
  const [id, revision] = execFileSync('docker', ['image', 'inspect', '--format',
    '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}', image], { encoding: 'utf8' }).trim().split(' ')
  if (!/^sha256:[0-9a-f]{64}$/.test(id) || revision !== sha) throw new Error(`Image identity mismatch for ${image}`)
  return id
}

export function buildArmImages(root: string, output: string, pins: Pins): Images {
  const sourceDir = join(output, 'source')
  const uBuild = join(output, 'u-build')
  mkdirSync(sourceDir)
  const patch = execFileSync('git', ['diff', pins.P, 'HEAD', '--', core], { cwd: root })
  for (const arm of ['P', 'C'] as const) {
    const source = join(sourceDir, arm)
    mkdirSync(source)
    const archive = execFileSync('git', ['archive', pins[arm]], { cwd: root, maxBuffer: 128 * 1024 * 1024 })
    execFileSync('tar', ['-xf', '-', '-C', source], { input: archive })
    const bridge = join(source, core)
    if (!readFileSync(bridge, 'utf8').includes('fukulow:wasm:init-resolved')) {
      execFileSync('git', ['apply'], {
        cwd: source, input: patch, env: { ...process.env, GIT_CEILING_DIRECTORIES: resolve(sourceDir) },
      })
    }
    if (!readFileSync(bridge, 'utf8').includes('fukulow:wasm:init-resolved')) throw new Error(`Missing init mark for ${arm}`)
    const env = {
      ...process.env, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
      RUSTUP_TOOLCHAIN: undefined, CARGO_TARGET_DIR: join(source, 'target'),
    }
    execFileSync('npm', ['--prefix', 'web', 'ci'], { cwd: source, env, stdio: 'inherit' })
    execFileSync('npm', ['--prefix', 'web', 'run', 'build'], { cwd: source, env, stdio: 'inherit' })
    verifyPadding(readWasmBuildAsset(join(source, 'web/dist')).wasm, 0)
  }
  const parent = join(sourceDir, 'P')
  execFileSync(process.execPath, [join(root, 'web/scripts/build-wasm-cap-arm.ts'), parent, uBuild], { stdio: 'inherit' })
  const images = {} as Images
  for (const arm of ['P', 'C', 'U'] as const) {
    const source = arm === 'C' ? join(sourceDir, 'C') : parent
    const sha = pins[arm]
    const image = `fukulow-wasm-cap:${arm.toLowerCase()}-${sha.slice(0, 12)}`
    const dist = arm === 'U' ? join(uBuild, 'dist') : join(source, 'web/dist')
    embedDist(source, dist, image, sha)
    images[arm] = { image, sha, id: imageId(image, sha) }
  }
  return images
}

function embedDist(source: string, dist: string, image: string, sha: string) {
  const measureDist = join(source, 'measure-dist')
  const dockerfile = join(source, 'Dockerfile.wasm-cap')
  const copy = 'COPY --from=web /app/web/dist web/dist'
  const production = readFileSync(join(source, 'Dockerfile'), 'utf8')
  if (production.split(copy).length !== 2) throw new Error('Cannot locate the production embed step')
  cpSync(dist, measureDist, { recursive: true })
  writeFileSync(dockerfile, production.replace(copy, 'COPY measure-dist web/dist'))
  try {
    execFileSync('docker', ['build', '--label', `org.opencontainers.image.revision=${sha}`, '-t', image, '-f', dockerfile, source], {
      stdio: 'inherit',
    })
  } finally {
    rmSync(measureDist, { recursive: true, force: true })
    rmSync(dockerfile, { force: true })
  }
}

// Package the files needed to deploy a release from its Compose directory.
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { imageRepository, sha256 } from './release-oci.ts'
import { parseTag } from './release-version.ts'

const bundleFiles = [
  '.env.example',
  'compose.yml',
  'compose.external-db.yml',
  'compose.external-proxy.yml',
  'compose.trial.yml',
  'deploy/Caddyfile',
  'deploy/db-grants.sql',
  'deploy/db-role-settings.sql',
  'deploy/db-roles.sql',
  'deploy/external-cloudflared.yml',
  'deploy/external-nginx.conf',
  'deploy/external-traefik.yml',
  'deploy/init-db-roles.sh',
  'deploy/nginx-acme.sh',
  'deploy/nginx.conf',
  'deploy/switch-proxy.sh',
]

function pinCompose(compose: string, image: string): string {
  const source = `    image: ${imageRepository}:\${FUKULOW_VERSION:?`
  for (const service of ['app', 'migrate']) {
    const section = new RegExp(`^  ${service}:\\n(?:^(?:    .*|[ \\t]*)\\n)*`, 'm').exec(compose)
    const images = section?.[0].match(/^    image: .*$/gm)
    if (!section || images?.length !== 1 || !images[0].startsWith(source) || !images[0].endsWith('}')) {
      throw new Error(`compose.yml ${service} must use the ${imageRepository} image selected by FUKULOW_VERSION`)
    }
    const pinned = section[0].replace(images[0], `    image: ${image}`)
    compose = compose.slice(0, section.index) + pinned + compose.slice(section.index + section[0].length)
  }
  return compose.replace(/^# Runs the published release image; build from source only .*\n/m, '')
}

// The allowlist contains only regular files with short ASCII paths. USTAR stores
// them directly, so filesystem timestamps, permissions and ownership never enter the archive.
function tarEntry(path: string, contents: Buffer): Buffer[] {
  const header = Buffer.alloc(512)
  const octal = (value: number, offset: number, width: number) =>
    header.write(value.toString(8).padStart(width - 1, '0'), offset, width - 1, 'ascii')
  header.write(path, 0, 100, 'ascii')
  octal(path.endsWith('.sh') ? 0o755 : 0o644, 100, 8)
  octal(0, 108, 8) // uid
  octal(0, 116, 8) // gid
  octal(contents.length, 124, 12)
  octal(0, 136, 12) // mtime
  header.fill(0x20, 148, 156) // Treat the checksum field as spaces when summing.
  header.write('0', 156, 'ascii')
  header.write('ustar\0' + '00', 257, 'ascii')
  octal(header.reduce((sum, byte) => sum + byte, 0), 148, 7)
  header[154] = 0
  const padding = (512 - contents.length % 512) % 512
  return [header, contents, Buffer.alloc(padding)]
}

export function buildBundle(root: string, output: string, tag: string, image?: string) {
  const { version } = parseTag(tag)
  const tagImage = `${imageRepository}:${version}`
  const pinned = image ?? tagImage
  const digest = pinned.slice(tagImage.length + 1)
  if (pinned !== tagImage && !(pinned.startsWith(`${tagImage}@`) && /^sha256:[0-9a-f]{64}$/.test(digest))) {
    throw new Error(`bundle ${tag} requires image ${tagImage} with an optional SHA-256 digest`)
  }

  const pointer = `Deployment documentation for ${tag}\nhttps://github.com/tkakkie/fukulow/blob/${tag}/docs/spec/deployment.md\n`
  const files = new Map([['README.txt', Buffer.from(pointer)]])
  for (const file of bundleFiles) {
    const path = join(root, file)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`required bundle file is missing or not a regular file: ${file}`)
    const contents = readFileSync(path)
    files.set(file, file === 'compose.yml' ? Buffer.from(pinCompose(contents.toString('utf8'), pinned)) : contents)
  }

  const blocks = [...files.keys()].sort().flatMap(path => tarEntry(path, files.get(path)!))
  const archive = gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]), { level: 9 })
  archive[9] = 255 // The gzip OS field must not depend on the build host.
  const filename = `fukulow-${tag}.tar.gz`
  const archivePath = join(output, filename)
  const checksumPath = `${archivePath}.sha256`
  mkdirSync(output, { recursive: true })
  writeFileSync(archivePath, archive)
  writeFileSync(checksumPath, `${sha256(archive).slice(7)}  ${filename}\n`)
  return { archivePath, checksumPath }
}

if (import.meta.main) {
  const [tag, output, image, extra] = process.argv.slice(2)
  if (!tag || !output || extra !== undefined) throw new Error('usage: release-bundle.ts <vX.Y.Z[-pre]> <output-dir> [ghcr.io/tkakkie/fukulow:VERSION[@sha256:DIGEST]]')
  const bundle = buildBundle(join(import.meta.dirname, '..'), output, tag, image)
  console.log(bundle.archivePath)
  console.log(bundle.checksumPath)
}

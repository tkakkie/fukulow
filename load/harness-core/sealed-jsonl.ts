import { createHash } from 'node:crypto'

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

export function readSealed(text: string, digest: string) {
  if (sha256(text) !== digest) throw new Error('Incomplete or tampered run evidence')
  return text.trimEnd().split('\n').map(line => JSON.parse(line))
}

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function startupProxyTls() {
  const dir = mkdtempSync(join(tmpdir(), 'fp1173-tls-'))
  try {
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', keyPath, '-out', certPath],
    { stdio: 'pipe', timeout: 5_000 })
    const key = readFileSync(keyPath)
    const cert = readFileSync(certPath)
    const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })
    return { key, cert, spkiHash: createHash('sha256').update(spki).digest('base64') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

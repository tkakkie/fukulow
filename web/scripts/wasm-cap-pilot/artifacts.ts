import { appendFileSync, writeFileSync } from 'node:fs'

export function stamp() {
  return { utc: new Date().toISOString(), monoMs: Number(process.hrtime.bigint()) / 1e6 }
}
export type Stamp = ReturnType<typeof stamp>

export function appendRecord(file: string, value: unknown) {
  appendFileSync(file, JSON.stringify(value) + '\n')
}

export function writeRecord(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
}

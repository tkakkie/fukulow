import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultDir } from './realtime-scenarios.ts'

// A minimal valid delivery fixture and client fixture, written to a temp directory with the real schema.
export const delivery = {
  kind: 'delivery',
  scenarios: [
    {
      id: 'valid-delivery',
      title: 'valid',
      covers: ['S2'],
      rust: { existing_tests: [] },
      setup: {
        organizations: ['o1'],
        members: [{ id: 'alice', organization: 'o1' }],
        channels: [{ id: 'general', organization: 'o1', visibility: 'public', creator: 'alice', messages: 2 }],
      },
      steps: [
        { do: 'connect', socket: 's1', as: 'alice' },
        { do: 'subscribe', socket: 's1', channel: 'general', after_seq: 0 },
        { do: 'expect', socket: 's1', events: [{ type: 'message', channel: 'general', seqs: [{ from: 1, to: 2 }] }, { type: 'subscribed', channel: 'general', caught_up_seq: 2 }] },
      ],
    },
  ],
}
export const client = {
  kind: 'client',
  scenarios: [
    {
      id: 'valid-client',
      title: 'valid',
      covers: ['C2'],
      steps: [
        { input: { type: 'watch', channel: 'A' }, effects: { required: [{ type: 'fetch_history', channel: 'A', page: 'latest', as: 'f0' }] } },
        { input: { type: 'history_result', respond_to: 'f0', messages: [{ from: 1, to: 3 }], has_more: false }, observe: { channels: { A: { cursor: 3, visible: [{ from: 1, to: 3 }] } } } },
      ],
    },
  ],
}

export type Mutate = (files: { delivery: any; client: any }) => void
/** Writes the minimal fixtures (after `mutate`) next to the real schema; `raw` replaces a file's text. */
export function fixtureDir(mutate: Mutate = () => {}, raw?: { file: string; text: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'realtime-fixtures-'))
  mkdirSync(join(dir, 'delivery'))
  mkdirSync(join(dir, 'client'))
  cpSync(join(defaultDir, 'schema.json'), join(dir, 'schema.json'))
  const files = { delivery: structuredClone(delivery), client: structuredClone(client) }
  mutate(files)
  writeFileSync(join(dir, 'delivery/valid.json'), JSON.stringify(files.delivery))
  writeFileSync(join(dir, 'client/valid.json'), JSON.stringify(files.client))
  if (raw) writeFileSync(join(dir, raw.file), raw.text)
  return dir
}

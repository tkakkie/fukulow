import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { nfcSource, nfcTables, scalarFunction, updateGenerated, verifiedText, verifyImage } from './generate-search-oracle.ts'

test('NFC tables omit compatibility mappings and exclude explicit, singleton and non-starter compositions', () => {
  const data = [
    '0041;A;Lu;0;L;',
    '00C0;A GRAVE;Lu;0;L;0041 0300',
    '0300;GRAVE;Mn;230;NSM;',
    '0301;ACUTE;Mn;230;NSM;',
    '0340;GRAVE TONE;Mn;230;NSM;0300',
    '0344;DIALYTIKA TONOS;Mn;230;NSM;0300 0301',
    '0958;QA;Lo;0;L;0915 093C',
    '212B;ANGSTROM;Lu;0;L;00C5',
    'FF21;FULLWIDTH A;Lu;0;L;<wide> 0041',
  ].join('\n')
  const tables = nfcTables(data, '0958 # DEVANAGARI LETTER QA')
  assert.match(tables, /\('\\u\{300\}', 230\)/)
  assert.match(tables, /\('\\u\{212b\}', "\\u\{c5\}"\)/)
  assert.match(tables, /\('\\u\{958\}', "\\u\{915\}\\u\{93c\}"\)/)
  assert.doesNotMatch(tables, /ff21/)
  const compositions = tables.split('const COMPOSITION:')[1]
  assert.match(compositions, /\(\('\\u\{41\}', '\\u\{300\}'\), '\\u\{c0\}'\)/)
  assert.doesNotMatch(compositions, /340|344|958|212b/)
})

test('the scalar oracle retains ASCII, removal and folding while dropping only final NFC', () => {
  const sql = readFileSync(new URL('../server/migrations/202611210725_message_search.sql', import.meta.url), 'utf8')
  const scalar = scalarFunction(sql)
  assert.match(scalar, /^CREATE FUNCTION pg_temp\.search_scalar/)
  assert.match(scalar, /THEN lower\(value COLLATE pg_catalog\."C"\)/)
  assert.match(scalar, /regexp_replace/)
  assert.match(scalar, /normalize\(casefold\(normalize\(scalar, NFKC\) COLLATE pg_catalog\.pg_unicode_fast\), NFKC\)/)
  assert.doesNotMatch(scalar, /, NFC\)|CREATE TABLE|fukulow_search_terms/)
  assert.throws(() => scalarFunction('SELECT 1'), /Unexpected SQL oracle/)
})

test('offline NFC regeneration matches the table in the Search test tree byte for byte', () => {
  const table = new URL('../server/src/messages/tests/search/oracle/generated/nfc.rs', import.meta.url)
  assert.deepEqual(readFileSync(table), Buffer.from(nfcSource()))
})

test('changed input bytes and drift from the Compose image are rejected', () => {
  const bytes = Buffer.from('pinned bytes')
  const hash = createHash('sha256').update(bytes).digest('hex')
  assert.equal(verifiedText('input', bytes, hash), 'pinned bytes')
  assert.throws(() => verifiedText('input', Buffer.from('changed bytes'), hash), /SHA-256 mismatch/)
  assert.doesNotThrow(() => verifyImage('pin', 'pin', 'image-id', 'image-id'))
  assert.throws(() => verifyImage('pin', 'floating', 'image-id', 'image-id'), /image pinned/)
  assert.throws(() => verifyImage('pin', 'pin', 'different-id', 'image-id'), /image pinned/)
})

test('regeneration check rejects stale output without rewriting it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fukulow-search-oracle-'))
  try {
    const file = pathToFileURL(join(dir, 'table.rs'))
    updateGenerated(file, 'original', true)
    updateGenerated(file, 'original', false)
    assert.throws(() => updateGenerated(file, 'stale', false), /regeneration differs/)
    assert.equal(readFileSync(file, 'utf8'), 'original')
  } finally {
    rmSync(dir, { recursive: true })
  }
})

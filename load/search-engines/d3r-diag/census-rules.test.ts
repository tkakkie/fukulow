import assert from 'node:assert/strict';
import test from 'node:test';
import { classify, common, describe, grams, nearMiss, pairs, typicalPair, windows, winner } from './census-rules.ts';

test('gram extraction counts distinct scalars before the ranked cap', () => {
  assert.deepEqual(grams(['開発', 'aaaa', 'a', '𠮷野家']), ['aaa', '開発', '𠮷野家']);
  const long = describe(['projectalpha42', 'buildstatus', 'deployment']);
  assert.equal(long.grams.length, 29);
  assert.equal(long.ranked.length, 8);
});

test('sample pairs sort by lexicographic byte order and preserve rank tie-breaking after capping', () => {
  assert.deepEqual(pairs(['zzz aaa bbb', '開発 api']).map(p => p.tokens), [['aaa', 'bbb'], ['zzz', 'aaa'], ['開発', 'api']]);
  assert.equal(winner(['first', 'second'], {first: 9000, second: 5000}, 16384), 'second');
  assert.equal(winner(['first', 'second'], {first: 9000, second: 5000}, 4096), 'first');
  assert.equal(winner(['first', 'second'], {first: 0, second: 0}, 1024), 'first');
});

test('typical pair bands use inclusive edges and a saturated default', () => {
  const candidate = describe(['abcdef', 'api']);
  const counts = Object.fromEntries(candidate.ranked.map(g => [g, 16384]));
  assert.ok(typicalPair('T3', candidate, counts));
  for (const [frequency, at4096, at1024] of [[1024, false, false], [1025, false, true], [4096, false, true],
    [4097, true, false], [16383, true, false], [16384, false, false]] as const) {
    counts[candidate.ranked[1]] = frequency;
    assert.equal(typicalPair('T4b', candidate, counts), at4096);
    assert.equal(typicalPair('T4c', candidate, counts), at1024);
  }
});

test('M uses shortest windows in sample body order; N reverses and joins the next two tokens', () => {
  const result = [...windows(['ab cd abcde one two', 'vw xyz foo'], 3)];
  assert.deepEqual(result[0], {tokens: ['abcde'], next: ['one', 'two']});
  assert.deepEqual(nearMiss(result[0])?.tokens, ['twoone']);
  assert.equal(nearMiss({tokens: ['abcde'], next: ['one']}), undefined);
  const m = describe(['abcde']);
  assert.ok(common(m, {abc: 16384, bcd: 17000, cde: 16384}));
  assert.ok(!common(m, {abc: 16383, bcd: 17000, cde: 16384}));
});

test('L254 uses the first 256-scalar substring, then the longest available token if no such substring exists', () => {
  const word = Array.from({length: 258}, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
  const found = Array.from(windows(['short', word + ' later'], 254))[0];
  assert.equal([...found.tokens[0]].length, 256);
  assert.equal(grams(found.tokens).length, 254);
  assert.deepEqual(Array.from(windows(['short longer', 'tiny'], 254))[0].tokens, ['longer']);
});

test('T4a qualifies on the observed counts only when t42 wins at cap 16384', async () => {
  const counts = {tic: 450759, t42: 5034, 開発: 172549, et4: 50008, cke: 450759, ick: 450759, ket: 450759};
  const qualifies = (t42: number) => classify({bodies: [], counts: {...counts, t42},
    normalize: async raw => raw.toLowerCase().split(' '), countNew: async () => ({}), matches: async () => 0});
  const observed = (await qualifies(counts.t42)).found.get('T4a');
  assert.deepEqual(observed?.tokens, ['開発', 'ticket42']);
  assert.ok(observed);
  assert.deepEqual([16384, 4096, 1024].map(cap => winner(observed.ranked, counts, cap)), ['t42', 'tic', 'tic']);
  assert.ok((await qualifies(16384)).empty.includes('T4a'));
});

test('N-L29 uses generic windows even when L1 fails its own match minimum', async () => {
  const word = 'abcdefghijklmnopqrstuvwxyz01234';
  const anchor = ['projectalpha42', 'buildstatus', 'deployment'];
  assert.equal(grams([word]).length, 29);
  const counts = Object.fromEntries(grams([word, ...anchor]).map(gram => [gram, 16384]));
  for (const l1Matches of [20, 21]) {
    const result = await classify({bodies: [word + ' one two'], counts: {...counts},
      normalize: async raw => raw.toLowerCase().split(' '),
      countNew: async terms => Object.fromEntries(terms.map(gram => [gram, 16384])),
      matches: async ([first]) => first === anchor[0] ? l1Matches : first === word ? 21 : first === 'twoone' ? 20 : 0});
    assert.deepEqual(result.found.get('N-L29')?.tokens, ['twoone']);
    assert.equal(result.found.has('L1'), l1Matches === 21);
    assert.equal(result.empty.includes('L1'), l1Matches === 20);
  }
});

test('unqualified classes remain empty and keep their IDs', async () => {
  const result = await classify({bodies: ['foo short'], counts: {}, normalize: async raw => raw.toLowerCase().split(' '),
    countNew: async () => ({}), matches: async () => 0});
  assert.ok(result.empty.includes('N-L29'));
  assert.ok(result.empty.includes('M-L254'));
  assert.ok(result.empty.includes('T3'));
  assert.ok(!result.found.has('M-L254'));
  assert.ok(result.found.has('T2a'));
});

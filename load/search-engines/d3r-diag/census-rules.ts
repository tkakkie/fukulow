import { drivingCandidates, tokens } from '../d3r/path.ts';
import { anchors, levels, type QueryId } from './plan.ts';

export const caps = [16384, 4096, 1024] as const;
const scalarLength = (word: string) => [...word].length;
export const compareText = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function grams(words: string[]) {
  return [...new Set(words.flatMap(word => {
    const chars = [...word];
    return chars.length < 2 ? [] : Array.from({length: Math.max(1, chars.length - 2)}, (_, i) =>
      chars.slice(i, i + 3).join(''));
  }))].sort(compareText);
}
export type Counts = Record<string, number>;
export const countFor = (counts: Counts, gram: string) => Object.hasOwn(counts, gram) ? counts[gram] : 0;

export function winner(candidates: string[], counts: Counts, cap: number) {
  return candidates.reduce((best, term) =>
    Math.min(cap, countFor(counts, term)) < Math.min(cap, countFor(counts, best)) ? term : best);
}
export type Candidate = {tokens: string[]; grams: string[]; ranked: string[]};
export type Window = {tokens: string[]; next: string[]};
export const describe = (words: string[]): Candidate => ({tokens: words, grams: grams(words), ranked: drivingCandidates(words)});

export function pairs(bodies: string[]) {
  const unique = new Set<string>();
  for (const body of bodies) {
    const words = tokens(body);
    for (let i = 0; i + 1 < words.length; i++) unique.add(words.slice(i, i + 2).join(' '));
  }
  return [...unique].sort(compareText).map(pair => describe(tokens(pair))).filter(pair => pair.ranked.length >= 2);
}

export function typicalPair(id: 'T3' | 'T5' | 'T4b' | 'T4c', candidate: Candidate, counts: Counts) {
  const ranked = candidate.ranked.map(gram => countFor(counts, gram));
  const [first, ...rest] = ranked;
  const minimum = Math.min(...ranked);
  if (id === 'T3') return ranked.length >= 4 && minimum >= caps[0];
  if (id === 'T5') return first < 2000 && rest.every(count => count > first);
  return first >= caps[0] && (id === 'T4b' ? minimum >= 4097 && minimum <= 16383 : minimum >= 1025 && minimum <= 4096);
}

export function* windows(bodies: string[], level: number): Generator<Window> {
  if (level === 254) {
    let longest: string[] = [];
    for (const body of bodies) {
      for (const word of tokens(body)) {
        const scalars = [...word];
        if (scalars.length >= 256) {
          yield {tokens: [scalars.slice(0, 256).join('')], next: []};
          return;
        }
        if (scalars.length > longest.length) longest = scalars;
      }
    }
    if (longest.length >= 2) yield {tokens: [longest.join('')], next: []};
    return;
  }
  for (const body of bodies) {
    const words = tokens(body);
    const candidates: Window[] = [];
    let width = Infinity;
    for (let start = 0; start < words.length; start++) {
      for (let end = start + 1; end <= words.length && end - start <= width; end++) {
        const slice = words.slice(start, end);
        const total = grams(slice).length;
        if (total > level || scalarLength(slice.join(' ')) > 256) break;
        if (total === level) {
          if (end - start < width) candidates.length = 0;
          width = end - start;
          candidates.push({tokens: slice, next: words.slice(end, end + 2)});
          break;
        }
      }
    }
    yield* candidates;
  }
}

export const nearMiss = (window: Window) => window.next.length === 2
  ? describe([...window.tokens.slice(0, -1), window.next[1] + window.next[0]]) : undefined;
export const common = (candidate: Candidate, counts: Counts) =>
  candidate.ranked.length === Math.min(8, candidate.grams.length) &&
  candidate.ranked.length > 0 && candidate.ranked.every(term => countFor(counts, term) >= caps[0]);

export function rare(window: Window, censusTokens: string[], counts: Counts) {
  for (const word of censusTokens) {
    const tail = [...word].slice(-3).join('');
    if (scalarLength(tail) !== 3 || countFor(counts, tail) < 100 || countFor(counts, tail) > 2000) continue;
    const candidate = describe([...window.tokens, word]);
    const rank = candidate.ranked.indexOf(tail) + 1;
    if (rank >= 2 && rank <= 4 && candidate.ranked.every(term => term === tail || countFor(counts, term) >= caps[0])) {
      return candidate;
    }
  }
}

function* anchorWindows(bodies: string[], anchor: string[]): Generator<Window> {
  for (const body of bodies) {
    const words = tokens(body);
    for (let start = 0; start + anchor.length <= words.length; start++) {
      if (anchor.every((word, i) => word === words[start + i])) {
        yield {tokens: anchor, next: words.slice(start + anchor.length, start + anchor.length + 2)};
      }
    }
  }
}

export type CensusInput = {
  bodies: string[];
  counts: Counts;
  countNew: (grams: string[]) => Promise<Counts>;
  matches: (words: string[]) => Promise<number>;
  normalize: (raw: string) => Promise<string[]>;
};

export async function classify(input: CensusInput) {
  const {bodies, counts, matches} = input;
  const found = new Map<QueryId, Candidate>();
  const empty: QueryId[] = [];
  const note = (id: QueryId, candidate: Candidate | undefined) => candidate ? found.set(id, candidate) : empty.push(id);
  async function extend(candidate: Candidate) {
    Object.assign(counts, await input.countNew(candidate.grams.filter(gram => !Object.hasOwn(counts, gram))));
  }

  for (const id of Object.keys(anchors) as (keyof typeof anchors)[]) {
    const candidate = describe(await input.normalize(anchors[id]));
    await extend(candidate);
    const countsOf = candidate.ranked.map(term => countFor(counts, term));
    const valid = {
      T1: candidate.ranked.length === 2 && common(candidate, counts),
      T2a: candidate.ranked.length === 1 && scalarLength(candidate.tokens[0]) === 3,
      T2b: candidate.ranked.length === 1 && scalarLength(candidate.tokens[0]) === 2,
      T4a: candidate.ranked.length > 1 && Math.min(...countsOf) === 2513 && countsOf[0] > 2513 &&
        winner(candidate.ranked, counts, caps[0]) === 't42',
      L1: candidate.grams.length === 29 && candidate.ranked.length === 8 && common(candidate, counts),
    }[id];
    note(id, valid ? candidate : undefined);
  }
  const samplePairs = pairs(bodies);
  for (const id of ['T3', 'T5', 'T4b', 'T4c'] as const) note(id, samplePairs.find(candidate => typicalPair(id, candidate, counts)));

  const censusTokens = [...new Set(bodies.flatMap(tokens))];
  for (const level of levels) {
    if (level === 2 || level === 29) {
      const id = level === 2 ? 'T1' : 'L1';
      const candidate = found.get(id);
      if (candidate && await matches(candidate.tokens) < 21) {
        found.delete(id);
        empty.push(id);
      }
      if (level === 2) continue;
    }
    const nLevel = level === 8 || level === 29 || level === 120 ? level : undefined;
    let m: Window | undefined;
    let n: Candidate | undefined;
    let attempts = 0;
    const source = level === 29 ? anchorWindows(bodies, found.get('L1')?.tokens ?? []) : windows(bodies, level);
    if (level === 29 && !found.has('L1')) {
      note('N-L29', undefined);
      continue;
    }
    for (const window of source) {
      const candidate = describe(window.tokens);
      if (!common(candidate, counts) || await matches(candidate.tokens) < 21) continue;
      m ??= window;
      if (!nLevel) break;
      if (++attempts > 50) break;
      const injected = nearMiss(window);
      if (injected) {
        const replacement = describe(await input.normalize(injected.tokens.join(' ')));
        await extend(replacement);
        if (common(replacement, counts) && await matches(replacement.tokens) <= 20) {
          n = replacement;
          break;
        }
      }
    }
    if (level !== 29) note(`M-L${level}`, m && describe(m.tokens));
    if (nLevel) note(`N-L${nLevel}`, n);
    if (level === 16 || level === 120) note(`R-L${level}`, m && rare(m, censusTokens, counts));
  }
  return {found, empty};
}

export type BodyKind = 'typical' | 'maximum' | 'expansion';

export function bodies(kind: BodyKind): readonly [old: string, replacement: string] {
  if (kind === 'expansion') return ['\uFDFA'.repeat(4000), '\u33AF'.repeat(4000)];
  const [first, second, length] = kind === 'typical' ? [0x3041, 0x30a1, 60] : [0x4e00, 0x5e00, 4000];
  const make = (start: number) => Array.from({length}, (_, i) => String.fromCodePoint(start + i)).join('');
  return [make(first), make(second)];
}

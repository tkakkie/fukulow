import { createHash } from 'node:crypto';
import { fixture, longBody, nights, type Arm } from '../../slice5/config.ts';

export const classification = 'DIAGNOSTIC';
export const revisions = nights.u2.commits;
export const u2Harness = '0b66d6321f1f35c7c6bbb60ab46a1e215aec712b';
export const arms: readonly Arm[] = ['B', 'A'];
export const probeRevisions = {
  ...revisions,
  S: '546a73a513c46f19acb116880c14fe5432cc25f6',
  R: 'c48f9ab815e5266fdb859aa41dcec44c72ebaceb',
} as const;
export type ProbeArm = keyof typeof probeRevisions;
export const rustArms = ['B', 'S', 'R'] as const;
export type RustArm = typeof rustArms[number];
export const rate = 100;

const hash16 = (n: number) => createHash('sha256').update(`160/${n}`).digest().readUInt16BE(0);
export const bodies = {
  original: longBody(hash16),
  control: longBody(n => hash16(n) % 4),
  short: fixture.shortBody,
};
export type Body = keyof typeof bodies;
export type Mode = 'rehearsal' | 'probe';

const bodyOrder = ['original', 'control', 'short'] as const;
export function runOrder<T extends ProbeArm>(selected: readonly T[]) {
  return bodyOrder.flatMap(body => selected.map(arm => ({ arm, body })));
}

export function workload(mode: Mode) {
  const rehearsal = mode === 'rehearsal';
  return { seconds: rehearsal ? 2 : 20, shortWarmup: rehearsal ? 1 : 5,
    perChannel: rehearsal ? 25 : fixture.perChannel };
}

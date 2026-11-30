import { createHash } from 'node:crypto';
import { fixture, longBody, nights } from '../../slice5/config.ts';

export const classification = 'DIAGNOSTIC';
export const revisions = { ...nights.u2.commits, A1266: nights.u2.commits.A } as const;
export const extractionChange = '3b8101094eb5c7f5b83c0d84ecef717b6cdc723f';
export const u2Harness = '0b66d6321f1f35c7c6bbb60ab46a1e215aec712b';
const originalArms = ['B', 'A'] as const;
export const arms = [...originalArms, 'A1266'] as const;
export type Arm = typeof arms[number];
export const rate = 100;

const hash16 = (n: number) => createHash('sha256').update(`160/${n}`).digest().readUInt16BE(0);
export const bodies = {
  original: longBody(hash16),
  control: longBody(n => hash16(n) % 4),
  short: fixture.shortBody,
};
export type Body = keyof typeof bodies;
export type Mode = 'rehearsal' | 'probe';
export const p1Bodies = ['original', 'control'] as const;

export function runOrder(p1Rerun: boolean) {
  const bodyOrder: readonly Body[] = p1Rerun ? p1Bodies : [...p1Bodies, 'short'];
  const armOrder: readonly Arm[] = p1Rerun ? arms : originalArms;
  return bodyOrder.flatMap(body => armOrder.map(arm => ({ arm, body })));
}

export function workload(mode: Mode) {
  const rehearsal = mode === 'rehearsal';
  return { seconds: rehearsal ? 2 : 20, shortWarmup: rehearsal ? 1 : 5,
    perChannel: rehearsal ? 25 : fixture.perChannel };
}

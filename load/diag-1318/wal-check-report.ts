import assert from 'node:assert/strict';
import { count } from './counters.ts';

export const walLabel = 'DIAGNOSTIC / NOT EVIDENCE';
const rate = 250, arm = 'D0';
export const duration = 300;
export const planned = rate * duration;
export const order = [1, 16, 16, 1] as const;
export type WalSize = typeof order[number];
export const walPlan = {label: walLabel, evidence: false, arm, rate, duration, maxWalSizeGB: order, planned} as const;

type ReadingCell = {maxWalSizeGB: WalSize; traffic: {planned: number; accepted: number};
  window: {requested: number; fpi: number; messages: number}};

export function walReport<T extends ReadingCell>(cells: T[]) {
  assert.deepEqual(cells.map(cell => cell.maxWalSizeGB), [...order], 'WAL check cells missing or out of order');
  const rows = cells.map(({traffic, window}) => {
    assert.equal(traffic.planned, planned, 'wrong planned Send count');
    const accepted = count(traffic.accepted, 'accepted Sends');
    assert.ok(accepted <= planned, 'accepted Sends exceed planned Sends');
    return {accepted, requested: BigInt(count(window.requested, 'requested checkpoints')),
      fpi: BigInt(count(window.fpi, 'full-page images')), messages: BigInt(count(window.messages, 'inserted Messages'))};
  });
  const a = [rows[0], rows[3]], b = [rows[1], rows[2]];
  const pool = ([first, second]: typeof rows) => ({
    checkpoints: first.requested + second.requested,
    fpi: first.fpi + second.fpi, messages: first.messages + second.messages,
  });
  const A = pool(a), B = pool(b);
  const atLeast99 = (row: typeof rows[number]) => row.accepted * 100 >= 99 * planned;
  const checkpointCut = A.checkpoints > 0n && 4n * B.checkpoints <= A.checkpoints;
  const fpiCut = A.messages > 0n && B.messages > 0n && A.fpi > 0n && 2n * B.fpi * A.messages <= A.fpi * B.messages;
  let reading: string;
  if (a.some(atLeast99) || !checkpointCut || !fpiCut) reading = 'Inconclusive';
  else if (b.every(atLeast99)) reading = 'Cause, and 16 GB is enough';
  else if (b.every(row => 4 * row.accepted >= 5 * Math.max(...a.map(row => row.accepted)))) reading = 'A cause, but not the only one';
  else reading = 'Not the main cause';
  const perMessage = (fpi: number, messages: number) => messages ? fpi / messages : null;
  return {label: walLabel, evidence: false, reading,
    cells: cells.map(cell => ({...cell, acceptedShare: cell.traffic.accepted / planned,
      fpiPerInsertedMessage: perMessage(cell.window.fpi, cell.window.messages)})),
    pooled: {A: {requested: Number(A.checkpoints), fpiPerInsertedMessage: perMessage(Number(A.fpi), Number(A.messages))},
      B: {requested: Number(B.checkpoints), fpiPerInsertedMessage: perMessage(Number(B.fpi), Number(B.messages))}},
  };
}

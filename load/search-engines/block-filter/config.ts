import { pageSize, searchTimeout } from '../d3r/path.ts';

export const classification = 'DIAGNOSTIC / NOT EVIDENCE';
export const primary = {
  blockBytes: 16_384,
  bitsPerTerm: 10,
  hashes: 7,
  maxFilterBytes: 7_500,
  reason: '16 KiB admits a whole 16,000-byte body. Ten bits and seven hashes target about 0.8% single-gram false positives before the cap. The 7,500-byte cap leaves room for the rest of the row on an 8 KiB page.',
} as const;

export const forcedTailBytes = 2 * primary.blockBytes;

export const w1 = {
  sha256: '949b6119e10decdccaccb98181f0784db400bde18cb6ae43ff2d57266a38d219',
  messages: 580_091,
  messageSearchTerms: 159_755_534,
};
export const histories = [1, 10] as const;
export const caches = ['warm', 'cold'] as const;
export const scopes = [1, 20, 224] as const;
export const classes = {
  rare: 'x%y',
  absent: 'qzv621blockfilterabsent',
  common: '確認',
  pair: '00 99',
  long: '本日の開発会議で検索の仕様を確認しました。',
  deep: '確認',
} as const;
export type Class = keyof typeof classes;
export const clients = 5;
export const batches = 4;
export const deepRankPerW1 = 1_000;
export const limits = { maximumMs: 2_000, w1P95Ms: 500, shortWalBytes: 600 };
export const gib = 1024 ** 3;
export const diskGiB = { hostOutput: 2, fullDocker: 64, smokeDocker: 1 };
export const walCells = [
  { id: 'short/hot', body: 'short', channels: 1 },
  { id: 'short/many', body: 'short', channels: 200 },
  { id: 'original/hot', body: 'original', channels: 1 },
  { id: 'original/many', body: 'original', channels: 200 },
] as const;

export function checkContract() {
  if (pageSize !== 20 || !searchTimeout.includes("'2s'"))
    throw new Error('Production Search page size or timeout changed');
}

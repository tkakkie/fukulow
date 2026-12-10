export const appCommit = '5ffc2b20fe737fac66afffe12be7c393e1d57a49';
export const appTag = `fukulow-notify-413:${appCommit.slice(0, 8)}`;
export const seed = 'notify-413-v1';
export const label = 'REHEARSAL / NOT EVIDENCE';
export const cells = ['steady', 'burst', 'fan-out'] as const;
export type Cell = typeof cells[number];
export type Arm = 'OFF' | 'ON';
export type Mode = 'smoke' | 'rehearsal' | 'formal';
export type Block = { cell: Cell; arm: Arm; ordinal: number; pages: number; channels: number; durationMs: number; bursts: number };

export function plan(mode: Mode): Block[] {
  const durations = mode === 'formal' ? [600, 360, 300] : mode === 'rehearsal' ? [120, 360, 60] : [3, 3, 3];
  return cells.flatMap((cell, index) => Array.from({ length: mode === 'smoke' ? 2 : cell === 'steady' ? 8 : 4 }, (_, i) => ({
    cell, arm: i % 2 === 0 ? 'OFF' : 'ON', ordinal: i + 1,
    pages: mode === 'smoke' ? 2 : 50, channels: mode === 'smoke' ? 3 : 20,
    durationMs: durations[index] * 1000, bursts: cell === 'burst' ? (mode === 'smoke' ? 1 : 6) : 0,
  })));
}

export type Slot = { atMs: number; writer: number; channel: number; kind: 'dm' | 'mention' | 'ordinary'; target?: number; burst?: number };
export const writers = 200;
export const burstIntervalMs = 60_000;
export const pageSize = 50;
export const openChannelIndex = 0;
export const burstChannelIndex = 1;

export function slots(block: Block): Slot[] {
  if (block.cell === 'burst') {
    return Array.from({ length: block.bursts * 200 }, (_, i) => ({
      atMs: Math.floor(i / 200) * burstIntervalMs + (i % 200) * 5, writer: i % 200,
      channel: burstChannelIndex, kind: 'mention', burst: Math.floor(i / 200),
    }));
  }
  if (block.cell === 'fan-out') {
    return Array.from({ length: block.durationMs / 1000 * block.channels }, (_, i) => ({
      atMs: Math.floor(i / block.channels) * 1000, writer: i % writers,
      channel: i % block.channels, kind: 'mention',
    }));
  }
  return Array.from({ length: block.durationMs / 40 }, (_, i): Slot => {
    const target = (Math.floor(i / 10) * 17 + 13) % block.pages;
    if (i % 10 === 0) return { atMs: i * 40, writer: target, channel: block.channels - 1 + target, target, kind: 'dm' };
    if (i % 5 === 0) return { atMs: i * 40, writer: i % writers, channel: i % (block.channels - 1), target, kind: 'mention' };
    return { atMs: i * 40, writer: i % 25 === 24 ? writers + (Math.floor(i / 25) % block.pages) : i % writers, channel: i % (block.channels - 1), kind: 'ordinary' };
  });
}

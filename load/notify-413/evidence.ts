import { readSealed } from '../harness-core/sealed-jsonl.ts';
import type { Block } from './plan.ts';

export type Create = { org: string; channel: string; id: string; seq: number; sender: string; eligible: string[]; burst?: number };
export type Notice = { at: number; tag: string | null; data: { organizationId?: string; channelId?: string; messageId?: string } | null };
export type Read = {
  id: string; at: number; end: number | null; status: number | null;
  channel?: string; after?: number; last?: number; hasMore?: boolean; floor?: number | null; events?: number;
  notification?: boolean; accepted?: boolean;
  skipped?: { last: number; floor: number }; gated?: number;
};
export type Width = { channel?: string; inFlight: number; queued: number };
export type Batch = { id: string; candidates: number; dispatched: number };
export type BurstSocket = { activity: number[]; subscribed: boolean; creates: number };
export type Page = {
  id: string; channels: string[]; reads: Read[]; widths: Width[]; notices: Notice[]; batches: Batch[];
  burstSocket?: BurstSocket;
};
export type Access = { id: string; page: number; channel?: string; status: number; ms: number; at?: number; end?: number; gated?: number };
export type Statement = { queryid: string; query: string; calls: number; total_exec_time: number };
export type Server = { cpuSeconds: number; durationMs: number; access: Access[]; statements: Statement[] };
export type BlockEvidence = {
  block: Block; start: number; planned: number; onSchedule: number; sendMs: number[]; creates: Create[];
  pages: Page[]; crashes: number; gates: { cooldown: boolean; pinning: boolean; hostBusy: boolean };
  problems: string[]; server: Server;
};
export type PageSetupFailure = {
  pageIndex: number;
  flags: { ready: boolean; subscribed: boolean; granted: boolean; hidden: boolean; baselines: boolean };
};
type RawEvidence = BlockEvidence | { block: Block; pageSetupFailure: PageSetupFailure };

export function readBlockEvidence(raw: string, digest: string): BlockEvidence[] {
  const rows: RawEvidence[] = raw ? readSealed(raw, digest) : [];
  return rows.filter((row): row is BlockEvidence => !('pageSetupFailure' in row));
}

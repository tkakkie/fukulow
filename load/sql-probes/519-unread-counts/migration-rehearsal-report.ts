import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RehearsalPlan } from './migration-rehearsal-plan.ts';

export const reportLabel = 'REHEARSAL / NOT EVIDENCE';
export type Timing = { seconds: number; walBytes: number; databaseBytes: number };
export type Inventory = { messages: number; counters: number; topics: number };
export type Check = { organizations: number; mismatches: number };
export type Step = { name: string; timing: Timing; check?: Check; rows?: Inventory; sanity?: string };
export type Report = {
  label: typeof reportLabel;
  plan: RehearsalPlan;
  startedAt: string;
  completedAt?: string;
  concurrentSends: false;
  lockTiming: 'included in total';
  environment: Record<string, unknown>;
  sources: Record<string, unknown>;
  steps: Step[];
  failure?: { step: string; detail: string };
};

type ForwardReads = Record<
  'nilCounterRows' | 'storedMain' | 'mainOrdinal' | 'mainOwnOrdinal' | 'storedTopic' | 'topicOrdinal' |
  'topicOwnOrdinal' | 'liveMain' | 'liveOwnMain' | 'liveTopic' | 'liveOwnTopic', number
>;

export function sanityResult(reads: ForwardReads) {
  return reads.nilCounterRows === 0 && reads.storedMain === reads.liveMain && reads.mainOrdinal === reads.liveMain &&
    reads.mainOwnOrdinal === reads.liveOwnMain && reads.storedTopic === reads.liveTopic &&
    reads.topicOrdinal === reads.liveTopic && reads.topicOwnOrdinal === reads.liveOwnTopic ? 'matched' : 'discrepancy';
}

function result(step: Step) {
  if (step.check) return `${step.check.mismatches} discrepancies / ${step.check.organizations} Organizations`;
  return step.sanity ? `Read sample ${step.sanity}` : '—';
}

export function rehearsalMarkdown(report: Report) {
  const { fixture: f, size, stepTimeoutMs } = report.plan;
  const lines = [
    report.label, '', `## ${size} · ${f.messages.toLocaleString('en-US')} Messages`, '',
    `${f.organizations} Organizations, ${f.messagesPerOrganization} Messages, ${f.membersPerOrganization} Members and ${f.publicChannelsPerOrganization} public Channels per Organization.`,
    `${f.messagesPerChannel} Messages per Channel, ${f.topicMessagePercent}% in ${f.topicsPerChannel} Topics and the rest in main. Batches of up to ${f.channelsPerBatch} Channels.`,
    `Senders rotate over ${f.rotatingSenders} Members. Every ${f.mentionEvery}th Message mentions Member ${f.measuredMember}, every ${f.ownEvery}th is their own and every ${f.deleteEvery}th is deleted. Bodies are ${f.bodyBytes} bytes.`,
    '', 'App drained. No concurrent sends. Migration times include lock acquisition and internal recounts.',
    `SQL step timeout ${stepTimeoutMs / 1000} s. WAL bytes are cluster-wide LSN deltas. Counter rows count message_append_counts.`, '',
    '| Step | Seconds | WAL bytes | DB bytes | Message rows | Counter rows | Topic rows | Result |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...report.steps.map(({ name, timing, rows, ...step }) => {
      const { seconds, walBytes, databaseBytes } = timing;
      return `| ${name} | ${seconds.toFixed(3)} | ${walBytes} | ${databaseBytes} | ${rows?.messages ?? '—'} | ${rows?.counters ?? '—'} | ${rows?.topics ?? '—'} | ${result({ name, timing, ...step })} |`;
    }),
  ];
  if (report.failure) lines.push('', `Run stopped during ${report.failure.step}. See report.json for the error.`);
  return lines.join('\n') + '\n';
}

export function writeRehearsalReport(out: string, report: Report) {
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(out, 'summary.md'), rehearsalMarkdown(report));
}

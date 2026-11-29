import { createHash } from 'node:crypto';
import { createCutover, seedCreateLog, topicPageMigration } from './f2-arm.ts';

export const preA3 = '5ef561e5';
export const pref2Migrations = [
  '202611221100_unread_counts.sql', topicPageMigration, '202611231100_unread_counts_update_first.sql', createCutover,
] as const;

const sizes = { '1m': 1_000_000, '10m': 10_000_000, '50m': 50_000_000 } as const;
export const usage = 'node load/sql-probes/519-unread-counts/migration-rehearsal.ts (--size 1m|10m|50m | --smoke) --out NEW_DIRECTORY [--cpu-sets "server=LIST;client=LIST[;housekeeping=LIST]"]';

export function rehearsalPlan(size: string | undefined, smoke: boolean) {
  if (smoke ? size !== undefined : size === undefined || !Object.hasOwn(sizes, size)) throw new Error(usage);
  const messages = smoke ? 20_000 : sizes[size as keyof typeof sizes];
  const organizations = 10;
  const messagesPerChannel = smoke ? 1_000 : 5_000;
  return {
    size: smoke ? 'smoke' : size!,
    stepTimeoutMs: (smoke ? 10 * 60 : 8 * 60 * 60) * 1000,
    fixture: {
      messages, organizations, messagesPerOrganization: messages / organizations,
      membersPerOrganization: 1_000, publicChannelsPerOrganization: messages / organizations / messagesPerChannel,
      messagesPerChannel, topicsPerChannel: 100, topicMessagePercent: 70, rotatingSenders: 200,
      mentionEvery: 50, ownEvery: 97, deleteEvery: 89, bodyBytes: 100, channelsPerBatch: 10,
      measuredMember: 2,
    },
  };
}

export type RehearsalPlan = ReturnType<typeof rehearsalPlan>;
export const seedFiles = ['seed-scaled-dimensions.sql', 'seed-scaled.sql'] as const;
export const rollback = 'f2-rollback.sql';

const id = (key: string) => createHash('md5').update(key).digest('hex');
const set = (values: Record<string, number | string>) =>
  Object.entries(values).map(([key, value]) => `\\set ${key} ${value}`).join('\n');
export const include = (file: string) => `\\i /work/sql/${file}\n`;

export function seedBatches(fixture: RehearsalPlan['fixture']) {
  const batches = [];
  for (let org = 1; org <= fixture.organizations; org++) {
    for (let first = 1; first <= fixture.publicChannelsPerOrganization; first += fixture.channelsPerBatch) {
      batches.push({ org, first, last: Math.min(first + fixture.channelsPerBatch - 1, fixture.publicChannelsPerOrganization) });
    }
  }
  return batches;
}

export function seedScript(plan: RehearsalPlan) {
  const f = plan.fixture;
  const vars = set({ organizations: f.organizations, members: f.membersPerOrganization, topics: f.topicsPerChannel,
    messages_per_channel: f.messagesPerChannel, senders: f.rotatingSenders, own_every: f.ownEvery,
    delete_every: f.deleteEvery, mention_every: f.mentionEvery, body_bytes: f.bodyBytes });
  const batches = seedBatches(f).map(({ org, first, last }) =>
    set({ org: id(`org-${org}`), org_number: org, first_channel: first, last_channel: last }) + '\n' +
    include(seedFiles[1]) +
    seedCreateLog.trimEnd().slice(0, -1) + `
WHERE organization_id = :'org'::uuid AND channel_id IN (
    SELECT md5('chan-' || :org_number || '-' || c)::uuid FROM generate_series(:first_channel, :last_channel) c
);\n`);
  return `${vars}\n${include(seedFiles[0])}${batches.join('')}`;
}

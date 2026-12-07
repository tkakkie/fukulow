// B3 identifies SQL by source until the harness binds the observer keys on each arm.
export type Statement = { readonly sql: string; readonly callsPerPage: number };
const once = (sql: string): Statement => ({ sql, callsPerPage: 1 });
const authorizedPage = once('messages::log::authorized_page_sql (scoped, generic plan)');
const visibility = 'channels::is_visible_scoped';
const barrier = 'messages::commit::lock (shared, scoped)';
const watermark = 'SELECT seq FROM channel_message_sequences';

const rest = {
  target: [authorizedPage],
  support: [
    once('auth::Auth Organization session lookup'),
    once(visibility),
    once(barrier),
    once(watermark),
  ],
};

export const statements = {
  'rest-50': rest,
  'rest-200': rest,
  websocket: {
    target: [authorizedPage],
    support: [
      { sql: 'messages::history::authorized_generation (initial + confirmation)', callsPerPage: 2 },
      { sql: 'channels::access::access_rows_sql (registration, post-registration, catch-up, confirmation)', callsPerPage: 4 },
      { sql: barrier, callsPerPage: 2 },
      { sql: watermark, callsPerPage: 2 },
    ],
  },
  'shared-refill': {
    target: [
      once('messages::log::replay_page_sql (scoped)'),
      once('channels::member_access_sql (scoped; fan_out via delivery_snapshot)'),
    ],
    support: [],
  },
} as const;

// Only these receipt purger queries may contribute background buffer activity.
export const purgerStatements = {
  B: [
    'auth::members::next_maintenance_organization',
    'messages::receipts::purge DELETE FROM operation_receipts',
  ],
  A: [
    'auth::members::receipt_discovery_organizations',
    'messages::receipts::HAS_EXPIRED_SQL',
    'messages::receipts::purge_sql DELETE FROM operation_receipts',
  ],
} as const;

const pageRelations = ['public.messages', 'public.channel_log', 'public.message_mentions',
  'public.users', 'public.organizations', 'public.message_reaction_counts',
  'public.channels', 'public.channel_members'] as const;
const watermarkRelations = [...pageRelations, 'public.channel_message_sequences'] as const;
const restRelations = [...watermarkRelations, 'public.account_sessions'] as const;
export const targetRelations = {
  'rest-50': restRelations,
  'rest-200': restRelations,
  websocket: watermarkRelations,
  'shared-refill': pageRelations,
} as const;

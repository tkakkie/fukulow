import type { Session } from './database.ts';
import { channels } from './paired-rules.ts';

export type FunctionTracking = 'none' | 'pl';
export const multiSenderRoleKey = (fixtureIndex: number) => `multiSender${fixtureIndex}`;
export const timedRoleKeys = ['writerReader', 'sender', 'senderBaseline', 'baselineSnapshotReader',
  'multiWriter', 'multiSenderBaseline', ...Array.from({ length: channels }, (_, i) => multiSenderRoleKey(i + 1))];

export interface RuntimeRole {
  user: string;
  bypass: boolean;
  super: boolean;
  owns: number;
  trackFunctions: string;
}

export function requireRuntimeRole(role: RuntimeRole | undefined, session: string, tracking: FunctionTracking | null = 'none'): asserts role is RuntimeRole {
  if (!role) throw new Error(`missing runtime role evidence: ${session}`);
  if (role.user !== 'fukulow_app' || role.bypass !== false || role.super !== false || role.owns !== 0) {
    throw new Error(`invalid runtime role evidence: ${session} ${JSON.stringify(role)}`);
  }
  if (tracking !== null && role.trackFunctions !== tracking) {
    throw new Error(`invalid track_functions setting: ${session} expected ${tracking}, got ${role.trackFunctions}`);
  }
}

// Query the backend about to execute the workload, outside its measured window.
export async function captureRuntimeRole(session: Pick<Session, 'query'>, label: string, tracking: FunctionTracking | null = 'none') {
  const role: RuntimeRole | undefined = JSON.parse(await session.query(`
SELECT json_build_object('user',current_user,'bypass',rolbypassrls,'super',rolsuper,
  'owns',(SELECT count(*) FROM pg_class WHERE relowner=r.oid AND relkind IN ('r','p','f')),
  'trackFunctions',current_setting('track_functions'))
FROM pg_roles r WHERE rolname=current_user;`) || 'null');
  requireRuntimeRole(role, label, tracking);
  return role;
}

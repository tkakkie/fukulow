import type { Query } from './psql.ts';

// Only errors attributable to the statement shape can exclude V4. Schema, permissions,
// cancellation, resource, connection and unrecognized failures invalidate the stage.
const variantStates = new Set(['0A000', '21000', '42601', '42804', '42P19', '42P21', '42P22', '54001']);

export class V4SqlError extends Error {
  readonly sqlstate: string;

  constructor(sqlstate: string) {
    super(`V4 SQL failed (SQLSTATE ${sqlstate})`);
    this.sqlstate = sqlstate;
  }
}

export async function rollbackV4(query: Query, state: string | undefined, prepared: boolean) {
  if (!state || !variantStates.has(state)) throw new Error(`Unexpected V4 statement SQLSTATE ${state}`);
  await query('ROLLBACK;');
  if (prepared) await query('DEALLOCATE diag_page;');
  throw new V4SqlError(state);
}

export async function v4Statement(query: Query, sql: string, prepared = false) {
  const lines = (await query(`\\set ON_ERROR_STOP 0
${sql}
\\echo :SQLSTATE
\\set ON_ERROR_STOP 1`)).split('\n');
  const state = lines.pop();
  if (state !== '00000') await rollbackV4(query, state, prepared);
  return lines.join('\n');
}

export type V4Status = {status: 'eligible'} | {status: 'NOT RUN'; reason: string; at?: string; sqlstate?: string};

export function v4Availability(onExcluded: (status: V4Status) => void) {
  let status: V4Status = {status: 'eligible'};
  function exclude(exclusion: Extract<V4Status, {status: 'NOT RUN'}>) {
    status = exclusion;
    onExcluded(status);
  }
  return {
    get status() { return status; },
    get eligible() { return status.status === 'eligible'; },
    exclude,
    async attempt<T>(at: string, work: () => Promise<T>) {
      if (status.status === 'NOT RUN') return undefined;
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof V4SqlError)) throw error;
        exclude({status: 'NOT RUN', at, sqlstate: error.sqlstate, reason: error.message});
        return undefined;
      }
    },
  };
}
export type V4Availability = ReturnType<typeof v4Availability>;

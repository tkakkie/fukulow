import type { Arm } from './c-gates.ts';

export interface Location {
  phase: string;
  point?: string;
  arm?: Arm;
  repeat?: number;
}

export type Update =
  | { type: 'enter'; id: number; name: string; ms: number; location: Location }
  | { type: 'leave'; id: number }
  | { type: 'stage'; location: Location }
  | { type: 'ceiling'; ms: number }
  | { type: 'evidence'; evidence: unknown }
  | { type: 'failure'; error: string; sqlstate?: string; cap?: boolean; notEvaluated?: boolean }
  | { type: 'valid-failure'; error: string }
  | { type: 'done'; exitCode: number };

export interface CControl {
  stage(phase: string, coordinates?: Omit<Location, 'phase'>): void;
  within<T>(name: string, ms: number, location: Location, work: () => Promise<T>): Promise<T>;
  ceiling(ms: number): void;
  evidence(evidence: unknown): void;
  sqlFailure(error: string): void;
  abort(error: unknown): void;
  validFailure(error: string): void;
  notEvaluated(reason: string): void;
}

export const noControl: CControl = {
  stage() {}, async within(_name, _ms, _location, work) { return work(); },
  ceiling() {}, evidence() {}, sqlFailure() {}, abort() {}, validFailure() {}, notEvaluated() {},
};

export function sqlCap(error: string) {
  const code = /\b(57014|55P03):\s*canceling statement due to (?:statement|lock) timeout\b/.exec(error)?.[1];
  if (code) return code;
  // SQLx emits the PostgreSQL message without the protocol's SQLSTATE field.
  const sqlx = /error returned from database: canceling statement due to (statement|lock) timeout\b/.exec(error)?.[1];
  return sqlx === 'statement' ? '57014' : sqlx === 'lock' ? '55P03' : undefined;
}

export function workerControl(send: (message: Update) => void,
    acknowledge: (listen: (id: number) => void) => void): CControl {
  let location: Location = { phase: 'session-setup' };
  let sequence = 0;
  let waiting: { id: number; resolve(): void } | undefined;
  acknowledge(id => {
    if (waiting?.id === id) {
      waiting.resolve();
      waiting = undefined;
    }
  });
  const sync = (message: Extract<Update, { type: 'enter' | 'leave' }>) => new Promise<void>(resolve => {
    waiting = { id: message.id, resolve };
    send(message);
  });
  return {
    stage(phase, coordinates) {
      location = { ...location, ...coordinates, phase };
      send({ type: 'stage', location });
    },
    async within(name, ms, next, work) {
      const previous = location;
      location = { ...previous, ...next };
      await sync({ type: 'enter', id: ++sequence, name, ms, location });
      const result = await work();
      await sync({ type: 'leave', id: ++sequence });
      location = previous;
      send({ type: 'stage', location });
      return result;
    },
    ceiling(ms) { send({ type: 'ceiling', ms }); },
    evidence(evidence) { send({ type: 'evidence', evidence }); },
    sqlFailure(error) {
      const sqlstate = sqlCap(error);
      if (sqlstate) send({ type: 'failure', error, sqlstate, cap: true });
    },
    abort(error) { send({ type: 'failure', error: String(error) }); },
    validFailure(error) { send({ type: 'valid-failure', error }); },
    notEvaluated(error) { send({ type: 'failure', error, notEvaluated: true }); },
  };
}

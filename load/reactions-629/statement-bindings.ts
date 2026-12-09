import { config, type Arm, type Surface } from './config.ts';
import type { Bindings } from './statement-bracket.ts';
import type { StatementObservation } from './statement-observer.ts';
import { matchesRefillStatement, matchesStatement, statementSources } from './statement-sources.ts';
import { dmDiscoveryOrganization, dmDiscoveryRevisions, maintenanceOrganizationBody,
  receiptDiscoveryBody, sessionRecheck } from './background-statements.ts';

const oid = (value: number) => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
const validQueryid = (queryid: string) => /^-?[1-9]\d*$/.test(queryid) && BigInt.asIntN(64, BigInt(queryid)) === BigInt(queryid);

// Observer text is evidence of an execution under the intended database, role and query level.
export function bindStatements(arm: Arm, observation: StatementObservation) {
  const { instance, dbid, observer, roles, entries } = observation;
  const userids = [observer, roles.api, roles.refill, roles.purger, roles.owner];
  if (!instance || !oid(dbid) || !userids.every(oid) || new Set(userids).size !== userids.length) {
    throw new Error('Invalid statement observer identity or harness roles');
  }
  const canonical = statementSources(arm);
  const bySurface = Object.entries(config.replay.observer.statements).map(([surface, { target, support }]) => {
    const userid = surface === 'shared-refill' ? roles.refill : roles.api;
    const sources = new Map<string, number>([...target, ...support].map(({ sql }) => [sql, userid]));
    for (const source of config.replay.observer.purgerStatements[arm]) sources.set(source, roles.purger);
    const matches = [...sources].map(([source, user]) => {
      const querySource = canonical.get(source);
      if (!querySource) throw new Error(`No canonical SQL for ${source} on arm ${arm}`);
      const matches = user === roles.refill ? matchesRefillStatement : matchesStatement;
      const candidates = entries.filter(entry => entry.dbid === dbid && entry.userid === user &&
        entry.toplevel === true && entry.query !== null && matches(querySource, entry.query));
      if (candidates.length !== 1) {
        throw new Error(`${surface}: ${candidates.length === 0 ? 'missing' : 'ambiguous'} observer key for ${source}`);
      }
      const { userid, toplevel, queryid, query, calls } = candidates[0];
      if (!validQueryid(queryid) || !Number.isSafeInteger(calls) || calls <= 0) {
        throw new Error(`Invalid observer entry for ${source}`);
      }
      return { source, key: { dbid, userid, toplevel, queryid }, query };
    });
    if (new Set(matches.map(({ key }) => JSON.stringify(key))).size !== matches.length) {
      throw new Error(`${surface}: multiple sources share an observer key`);
    }
    const bindings: Bindings = Object.fromEntries(matches.map(({ source, key }) => [source, key]));
    return [surface as Surface, { bindings, matches }] as const;
  });
  return { instance, dbid, observer, roles, surfaces: Object.fromEntries(bySurface) as Record<Surface, typeof bySurface[number][1]> };
}

type Identity = Pick<StatementObservation, 'dbid' | 'roles'>;
type StatementRows = readonly (Omit<StatementObservation['entries'][number], 'query'> & { query?: string | null })[];

function findStatement(identity: Identity, entries: StatementRows,
  spec: { source: string; role: 'api' | 'owner'; toplevel: boolean; sql: string }) {
  const matches = entries.filter(entry => entry.dbid === identity.dbid && entry.userid === identity.roles[spec.role] &&
    entry.toplevel === spec.toplevel && entry.query && matchesStatement(spec.sql, entry.query));
  if (matches.length > 1) throw new Error(`Ambiguous background statement key for ${spec.source}`);
  const match = matches[0];
  if (!match) return;
  const { dbid, userid, toplevel, queryid, query, calls } = match;
  if (!validQueryid(queryid) || !Number.isSafeInteger(calls) || calls <= 0)
    throw new Error(`Invalid background statement key for ${spec.source}`);
  return { key: { dbid, userid, toplevel, queryid }, query, calls };
}

export function bindBackground(arm: Arm, identity: Identity, entries: StatementRows) {
  const specs = [maintenanceOrganizationBody, dmDiscoveryOrganization, dmDiscoveryRevisions,
    ...(arm === 'A' ? [receiptDiscoveryBody] : [])];
  return Object.fromEntries(specs.flatMap(spec => {
    const match = findStatement(identity, entries, spec);
    return match ? [[spec.source, match.key]] : [];
  })) as Bindings;
}

export function sessionRecheckCalls(observation: StatementObservation) {
  return findStatement(observation, observation.entries, sessionRecheck)?.calls ?? 0;
}

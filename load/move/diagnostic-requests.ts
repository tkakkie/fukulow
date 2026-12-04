import type { DiagnosticLane } from './diagnostic-integrity.ts';
import type { diagnosticScenarios } from './diagnostic-stream.ts';

type Scenario = typeof diagnosticScenarios[number];
const idPattern = /^D-(?:2|100|1000)-r[1-3]-(?:baseline|move)-(send|move|reader|channels|topic[0-3])-\d{1,16}$/;
export const requestScenario = (id: string) => idPattern.exec(id)?.[1] as Scenario | undefined;

export type Dispatch = { id: string; scenario: Scenario; at: number };
export type ClientTerminal = 'response' | 'timeout' | 'cancelled' | 'transport_error';
export type ClientOutcome = Dispatch & { status: number; terminal: ClientTerminal; durationMs: number };
export type ServerOutcome = { id: string; lane: DiagnosticLane; at: number; status: number; reason: string };

export type RequestClass = 'matched' | 'server-only' | 'client-only' | 'mismatched status' | 'duplicate ID';
export type RequestException = {
  id: string; lane: DiagnosticLane; classification: Exclude<RequestClass, 'matched'>;
  client?: ClientOutcome; server?: ServerOutcome; dispatch?: Dispatch;
};
type RequestCount = {
  lane: DiagnosticLane; classification: RequestClass;
  client: string; server: string; reason?: string; count: number; exampleIds: string[];
};

export function requestLane(scenario: Scenario): DiagnosticLane {
  if (scenario === 'send' || scenario === 'move' || scenario === 'reader' || scenario === 'channels') return scenario;
  return 'topics';
}

function indexRecords<T extends { id: string }>(records: readonly T[], duplicates: Set<string>) {
  const byId = new Map<string, T>();
  for (const record of records) {
    if (byId.has(record.id)) duplicates.add(record.id);
    else byId.set(record.id, record);
  }
  return byId;
}

// k6 and the server log on the same host clock; allow only their millisecond rounding.
const timeoutOrderToleranceMs = 1;

function classify(client?: ClientOutcome, server?: ServerOutcome, dispatch?: Dispatch): Exclude<RequestClass, 'duplicate ID'> {
  if (!server) return 'client-only';
  if (!client) return 'server-only';
  if (requestLane(client.scenario) !== server.lane) return 'mismatched status';
  if (client.terminal === 'response' && client.status > 0) {
    return client.status === server.status ? 'matched' : 'mismatched status';
  }
  if (client.status > 0) return 'mismatched status';
  if (client.terminal === 'cancelled' && server.status === 0) return 'matched';
  // A send can keep running in its detached task after k6 closes the HTTP request.
  // The handler drop accounts for the HTTP timeout only if it follows the timeout; PostgreSQL counts later commits.
  if (client.terminal === 'timeout' && client.scenario === 'send' && server.status === 0 &&
      server.reason === 'handler_dropped' && dispatch?.scenario === 'send' && dispatch.at <= client.at &&
      client.at + client.durationMs <= server.at + timeoutOrderToleranceMs)
    return 'matched';
  return 'server-only';
}

export const channelList503Reasons = ['channel_list_global_queue', 'channel_list_organization_queue',
  'channel_list_member_queue', 'channel_list_wait_expired'] as const;

export function reconcileRequests(dispatches: readonly Dispatch[], clients: readonly ClientOutcome[], servers: readonly ServerOutcome[]) {
  const duplicateIds = new Set<string>();
  const dispatchById = indexRecords(dispatches, duplicateIds);
  const clientById = indexRecords(clients, duplicateIds);
  const serverById = indexRecords(servers, duplicateIds);
  const ids = new Set([...dispatchById.keys(), ...clientById.keys(), ...serverById.keys()]);
  const counts = new Map<string, RequestCount>();
  const exceptions: RequestException[] = [];
  const explained503ByLane: Partial<Record<DiagnosticLane, number>> = {};
  for (const id of ids) {
    const dispatch = dispatchById.get(id), client = clientById.get(id), server = serverById.get(id);
    const scenario = client?.scenario ?? dispatch?.scenario ?? requestScenario(id);
    const lane = scenario ? requestLane(scenario) : server!.lane;
    const classification = duplicateIds.has(id) ? 'duplicate ID' : classify(client, server, dispatch);
    const clientStatus = client?.terminal === 'response' ? String(client.status)
      : client?.terminal ?? (dispatch ? 'no terminal outcome' : 'missing');
    const serverStatus = server ? server.status ? String(server.status) : 'cancelled' : 'missing';
    const key = JSON.stringify([lane, classification, clientStatus, serverStatus, server?.reason]);
    const row = counts.get(key) ?? { lane, classification, client: clientStatus, server: serverStatus,
      reason: server?.reason, count: 0, exampleIds: [] };
    row.count++;
    counts.set(key, row);
    if (classification !== 'matched') {
      exceptions.push({ id, lane, classification, client, server, dispatch });
      if (row.exampleIds.length < 5) row.exampleIds.push(id);
    } else if (server?.status === 503 && (server.reason === 'channel_queue_full' ||
        ((lane === 'channels' || lane === 'reader') && channelList503Reasons.some(reason => reason === server.reason)))) {
      explained503ByLane[lane] = (explained503ByLane[lane] ?? 0) + 1;
    }
  }
  return { counts: [...counts.values()], exceptions, explained503ByLane };
}

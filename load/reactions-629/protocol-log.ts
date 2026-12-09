export type ProtocolSteps = Readonly<{ parse: number; bind: number; execute: number; simple: number }>;

export const protocolMarker = (id: string, ordinal: number) => `SELECT 'replay-protocol-${id}-${ordinal}';`;

const record = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ UTC \[\d+\] \[([^@\]]*)@([^\]]*)\] LOG:\s+(.*)$/;
const duration = /^duration: \d+(?:\.\d+)? ms\s+(?:(parse|bind|execute) [^:]+:|statement:)\s*(.*)$/;

export function protocolRequestCounts(log: string, id: string, requests: number,
  database: string, observer: string, role: string, refill: boolean): ProtocolSteps[] | null {
  const result: ProtocolSteps[] = [];
  let ordinal = 0;
  let counts = { parse: 0, bind: 0, execute: 0, simple: 0 };
  for (const line of log.split('\n')) {
    const entry = record.exec(line);
    if (!entry || entry[2] !== database) continue;
    const [, user, , message] = entry;
    const step = duration.exec(message);
    if (user === observer && step && !step[1] && step[2] === protocolMarker(id, ordinal)) {
      if (ordinal++ % 2 === 0) {
        counts = { parse: 0, bind: 0, execute: 0, simple: 0 };
      } else {
        if (counts.bind !== counts.execute || counts.simple + counts.execute === 0) return null;
        result.push(counts);
        if (result.length === requests) return result;
      }
    } else if (ordinal % 2 === 1 && user === role && message.startsWith('duration:')) {
      if (!step) return null;
      const [, phase, query] = step;
      // The Compose readiness probe can share the API pool.
      if (!refill && /^SELECT 1;?$/.test(query)) continue;
      // Account Session cleanup and DM discovery reclamation also use the API pool.
      // Their transactions cannot be attributed to the request by login role.
      if (!refill && /^(?:DELETE FROM account_sessions|SELECT .*maintenance_organization|SELECT .*FROM dm_discovery_counters)\b/.test(query))
        return null;
      // PREPARE is connection setup for the probe. The page is the two EXECUTEs.
      if (refill && !phase && /^PREPARE (?:refill|recipients) \(/.test(query)) continue;
      counts[(phase ?? 'simple') as keyof ProtocolSteps]++;
    }
  }
  return null;
}

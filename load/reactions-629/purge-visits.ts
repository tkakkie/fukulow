import { timestampUs } from '../receipt-reclaim/logs.ts';
import { config } from './config.ts';
import type { Sweep } from './reclaim.ts';

type Outcome = Sweep['visits'][number]['outcome'];
type Visit = Readonly<{
  sweep: number; sequence: number; atUs: number; organization: string;
} & ({ phase: 'discovery'; outcome: Outcome | 'pending' } | { phase: 'reclaim'; outcome: Outcome })>;

const ids = config.reclaim.organizations.map(org => org.id);
const target = 'fukulow_receipt_purge_measurement';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function readPurgeVisit(line: string): Visit | null {
  const entry = JSON.parse(line);
  if (entry?.target !== target || entry.fields?.event !== 'receipt_purge_visit') return null;
  const { organization, sweep, sequence, phase, outcome } = entry.fields;
  if (entry.level !== 'TRACE' || !uuid.test(organization) || !Number.isSafeInteger(sweep) || sweep < 1 ||
      !Number.isSafeInteger(sequence) || sequence < 1 ||
      (phase !== 'discovery' && phase !== 'reclaim') ||
      !['success', 'failed', 'timed-out', ...(phase === 'discovery' ? ['pending'] : [])].includes(outcome)) {
    throw new Error('Malformed receipt purge visit');
  }
  return { sweep, sequence, atUs: timestampUs(entry.timestamp), organization, phase, outcome };
}

// A discovery probe that returns empty is a successful zero-work visit. A queued
// Organization only succeeds once a batch returns successfully for that sweep.
export function trackPurgeVisits(organizations: Readonly<Record<string, string>>) {
  if (Object.keys(organizations).length !== ids.length || ids.some(id => !uuid.test(organizations[id] ?? '')) ||
      new Set(Object.values(organizations)).size !== ids.length) {
    throw new Error('Bind all 20 preregistered Organizations to distinct UUIDs');
  }
  const labels = new Map(ids.map(id => [organizations[id], id]));
  const records: Visit[] = [];
  const sweeps = new Map<number, {
    discoveries: Set<string>; outcomes: Map<string, Outcome>; sampled: boolean;
  }>();
  let latestSweep = 0;
  let lastSequence: number | undefined;
  return {
    accept(visit: Visit) {
      const id = labels.get(visit.organization);
      if (!id || visit.sweep < latestSweep) throw new Error('Unexpected Organization or sweep in purge visit stream');
      if (lastSequence !== undefined && visit.sequence !== lastSequence + 1) {
        throw new Error('Gap or restart in purge visit stream');
      }
      lastSequence = visit.sequence;
      latestSweep = visit.sweep;
      records.push(visit);
      const sweep = sweeps.get(visit.sweep) ?? { discoveries: new Set<string>(), outcomes: new Map<string, Outcome>(), sampled: false };
      sweeps.set(visit.sweep, sweep);
      if (visit.phase === 'discovery') {
        if (sweep.discoveries.has(id)) throw new Error('Duplicate discovery in purge sweep');
        sweep.discoveries.add(id);
        if (visit.outcome !== 'pending' && !sweep.outcomes.has(id)) sweep.outcomes.set(id, visit.outcome);
      } else if (visit.outcome !== 'success' || (sweep.discoveries.has(id) && !sweep.outcomes.has(id))) {
        // Failures are sticky, including failures of any additional batch in this sweep.
        sweep.outcomes.set(id, visit.outcome);
      }
      if (!sweep.sampled && ids.every(org => sweep.outcomes.get(org) === 'success')) {
        sweep.sampled = true;
        return { sweep: visit.sweep, atUs: visit.atUs };
      }
      return null;
    },
    evidence(samples: ReadonlyMap<number, Sweep['sample']>) {
      return {
        visits: records.slice(),
        sweeps: Array.from(sweeps, ([sweep, { outcomes }]) => ({
          sweep,
          visits: Array.from(outcomes, ([organization, outcome]) => ({ organization, outcome })),
          sample: samples.get(sweep),
        })),
      };
    },
  };
}

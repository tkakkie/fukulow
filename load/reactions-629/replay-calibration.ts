import { verifyReplayArm, type buildReplayArm } from './arm-provenance.ts';
import { observedPageCalls } from './calibration-counts.ts';
import type { Arm, Cell } from './config.ts';
import { readTimeline } from './http-replay.ts';
import type { MixedPage } from './mixed-overlay.ts';
import { replayDatabase } from './replay-database.ts';
import type { ReplayFixture } from './replay-fixture.ts';
import { prepareReplayBlock } from './replay-preflight.ts';
import { replayUnits } from './replay-schedule.ts';
import { readPage, withReplayTraffic } from './replay-traffic.ts';
import { incompleteRequest, judgeRequests } from './requests.ts';
import { roles } from './runner-stack.ts';
import { readStatementObservation } from './statement-observer.ts';
import type { Stack } from '../slice5/stack.ts';

export type ReplayArm = {
  arm: Arm; candidate: string; build: ReturnType<typeof buildReplayArm>; stack: Stack;
  fixture: ReplayFixture; cell: Cell; purgerRole: string; reactors: number;
};
export type RecordEvidence = (file: string, value: unknown) => void;

export function runPreflight(input: ReplayArm, save: RecordEvidence, calibration: boolean) {
  const { fixture, stack, arm, cell, purgerRole } = input;
  return prepareReplayBlock({ ...input, calibration, observerRole: roles.observer, refillRole: roles.refill, purgerRole,
    fixture: fixture.hashes,
    ...(cell === 'b' ? { cell, channels: fixture.cases, async readPage(page: MixedPage) {
      const result = await readPage(stack, arm, fixture, page);
      if (incompleteRequest(result.outcome)) throw new Error(`Incomplete mixed page on ${page.channel.name}/${page.surface}`);
      return result.positions;
    } } : { cell }),
  }, evidence => save('preflight', evidence));
}

export async function calibrateReplay(input: ReplayArm, save: RecordEvidence) {
  const { stack, arm, candidate, build, fixture, cell, purgerRole } = input;
  save('provenance', verifyReplayArm(arm, candidate, build, stack.app));
  const database = replayDatabase(stack, roles.observer, roles.refill, purgerRole);
  const observe = () => readStatementObservation(database.sql, database.roles);
  const issues: string[] = [];
  for (const [index, unit] of replayUnits(cell, fixture).entries()) {
    const name = `${unit.label}-${unit.surface}`;
    try {
      await withReplayTraffic(stack, arm, fixture, unit, index, async traffic => {
        const before = observe();
        const pages = await traffic(2, 0, false);
        const counts = observedPageCalls(arm, unit.surface, pages.length, before, observe());
        save(name, { pages, counts });
        if (judgeRequests(pages.map(page => page.outcome)).incomplete.length || counts.some(count => !count.matches))
          issues.push(`${name}: incomplete pages or statement counts differ`);
      });
    } catch (error) {
      issues.push(`${name}: ${error instanceof Error ? error.message : 'request failed'}`);
    }
  }
  for (const channel of fixture.cases) {
    try {
      await Promise.all(Array.from({ length: 4 }, (_, reader) => readTimeline(stack.base, fixture, channel.id, reader, false)));
    } catch {
      issues.push(`${channel.name}: timeline request failed`);
    }
  }
  try {
    await runPreflight(input, save, true);
  } catch (error) {
    issues.push(error instanceof Error ? error.message : 'preflight failed');
  }
  if (purgerRole === roles.api) issues.push('Pinned arm shares its API role with the purger');
  save('checks', { issues });
  return issues;
}

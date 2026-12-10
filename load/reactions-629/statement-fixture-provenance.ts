import { readFileSync } from 'node:fs';
import { config } from './config.ts';

export function validateStatementFixtureCommits(candidate: string, fixtures = new URL('./fixtures/', import.meta.url)) {
  const commits = { A: candidate, B: config.replay.arms.B };
  for (const arm of ['A', 'B'] as const) {
    const file = `statements-${arm.toLowerCase()}.sql`;
    const [header] = readFileSync(new URL(file, fixtures), 'utf8').split(/\r?\n/, 1);
    const match = /^-- Arm ([AB]) \(([a-f0-9]{40})\)$/.exec(header);
    if (match?.[1] !== arm || match[2] !== commits[arm]) {
      throw new Error(`fixtures/${file} expected arm ${arm} SHA ${commits[arm]}, found header ${JSON.stringify(header)}. Regenerate the fixture.`);
    }
  }
}

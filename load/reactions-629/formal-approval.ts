import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FormalSuite } from './formal-run.ts';

export function requireSeparateGo(runs: string, suite: FormalSuite, go: string) {
  for (const entry of readdirSync(runs, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('reactions-629-')) continue;
    for (const file of ['configuration.json', 'formal.json', 'results.json']) {
      let evidence: { go?: string; suite?: FormalSuite };
      try {
        evidence = JSON.parse(readFileSync(join(runs, entry.name, file), 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (evidence.go !== go) continue;
      if (evidence.suite && evidence.suite !== suite)
        throw new Error(`Go already recorded for ${evidence.suite}. ${suite} requires a separate go`);
      if (!evidence.suite)
        throw new Error('Go already recorded without a suite. Use a separate suite-specific go');
      throw new Error(`Go already used for ${suite}. Each run requires a fresh go`);
    }
  }
}

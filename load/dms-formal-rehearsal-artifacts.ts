import { readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rehearsalMark } from './dms-formal-rehearsal.ts';

export const rehearsalReceipt = 'rehearsal.json';
export const rawRehearsalSuffix = '.REHEARSAL-NOT-EVIDENCE.acceptance-false';

export function markRehearsal(value: unknown) {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value : { records: value };
  return { ...record, ...rehearsalMark };
}

export function writeRehearsalReceipt(directory: string) {
  writeFileSync(join(directory, rehearsalReceipt), JSON.stringify(rehearsalMark, null, 2), { mode: 0o600 });
}

// Preserve original bytes for logs, certificates and other raw inputs. Archives carry
// the rehearsal receipt as a member. Publish JSON copies only after their consumers finish.
export function markRehearsalOutput(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      markRehearsalOutput(path);
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      let value: unknown;
      try { value = JSON.parse(readFileSync(path, 'utf8')); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        renameSync(path, path + rawRehearsalSuffix);
        continue;
      }
      const temp = path + '.marking';
      writeFileSync(temp, JSON.stringify(markRehearsal(value), null, 2), { mode: 0o600 });
      renameSync(temp, path);
    } else if (entry.isFile() && !entry.name.endsWith('.tgz') &&
        (entry.name !== 'client-cpu.jsonl' || statSync(path).size === 0)) {
      renameSync(path, path + rawRehearsalSuffix);
    }
  }
}

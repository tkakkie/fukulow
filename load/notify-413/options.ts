import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { appCommit, type Mode } from './plan.ts';

const modes = new Set<string>(['smoke', 'rehearsal', 'formal']);
export const usage = 'run.ts smoke|rehearsal|formal <absolute-kit> <absolute-new-output> <absolute-go.json>';

export function args(argv: string[]) {
  const [mode, kit, out, goFile, ...extra] = argv;
  if (!modes.has(mode) || extra.length || ![kit, out, goFile].every(path => path && isAbsolute(path)) || kit === out) {
    throw new Error(usage);
  }
  return { mode: mode as Mode, kit, out, goFile };
}

export function readGo(path: string, mode: Mode) {
  return validateGo(JSON.parse(readFileSync(path, 'utf8')), mode);
}

export function validateGo(value: unknown, mode: Mode) {
  const go = value as { issue?: number; mode?: string; app?: string; quote?: string; date?: string } | null;
  if (go?.issue !== 413 || go.mode !== mode || go.app !== appCommit ||
      typeof go.quote !== 'string' || !go.quote.trim() ||
      typeof go.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(go.date) ||
      !Number.isFinite(Date.parse(go.date)) || new Date(go.date).toISOString().slice(0, 10) !== go.date) {
    throw new Error('Requires the separate #413 go for this mode and pinned app commit');
  }
  return { quote: go.quote, date: go.date };
}

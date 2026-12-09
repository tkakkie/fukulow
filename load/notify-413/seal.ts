import { readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { harnessHashes } from '../harness-core/provenance.ts';

export function artifactHashes(out: string) {
  const paths = readdirSync(out, { recursive: true, encoding: 'utf8' }).filter(path =>
    ['writer.jsonl', 'chromium-affinity.jsonl', 'compose.override.yml', 'Caddyfile'].includes(basename(path))).sort();
  return paths.length ? harnessHashes(paths, out) : {};
}

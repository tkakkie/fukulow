import { readdirSync } from 'node:fs';
import { harnessHashes } from '../harness-core/provenance.ts';

export const sharedFiles = [
  'load/compose.yml', 'load/package.json', 'load/package-lock.json', 'load/tsconfig.json',
  'deploy/init-db-roles.sh', 'deploy/db-roles.sql', 'deploy/db-role-settings.sql', 'deploy/db-grants.sql',
  'load/launcher/host-busy.ts', 'load/harness-core/host.ts', 'load/harness-core/host-record.ts',
  'load/harness-core/cpusets.ts', 'load/harness-core/frequency-layout.ts', 'load/harness-core/postgres.ts',
  'load/harness-core/stages.ts', 'load/harness-core/provenance.ts', 'load/harness-core/checkout.ts',
  'load/harness-core/nearest-rank.ts',
];

export function provenance() {
  const directory = 'load/receipt-reclaim';
  const sources = readdirSync(directory).filter(name => /\.(ts|txt)$/.test(name)).sort();
  return harnessHashes([...sharedFiles, ...sources.map(name => `${directory}/${name}`)]);
}

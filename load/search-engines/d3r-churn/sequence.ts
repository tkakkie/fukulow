import assert from 'node:assert/strict';
import { modelLabel, type Stage } from './design.ts';
import { heap, lookup } from './sampler.ts';

export const snapshots = ['W0', 'W1', modelLabel, 'W3 IDLE', 'W3 VACUUM', 'W3 REINDEX'] as const;
export type SnapshotId = typeof snapshots[number];
export const searchStage = (id: SnapshotId) => `${id} Search` as const;
export const consistencyStage = (id: 'W1' | typeof modelLabel) => `${id} consistency` as const;
export const runStages = [searchStage('W0'), 'W1 Sends', searchStage('W1'), consistencyStage('W1'),
  modelLabel, searchStage(modelLabel), consistencyStage(modelLabel),
  'W3 IDLE', searchStage('W3 IDLE'), 'W3 VACUUM', searchStage('W3 VACUUM'),
  'W3 REINDEX', searchStage('W3 REINDEX'), 'Final identity'] as const;
export type RunStage = typeof runStages[number];

export async function sequence(mode: Stage, actions: {
  checkScope: (stage: RunStage) => void;
  sql: (text: string, maintenance?: 'W3 VACUUM' | 'W3 REINDEX') => Promise<unknown>;
  snapshot: (name: SnapshotId) => Promise<void>;
  sends: () => Promise<boolean | null>;
  model: () => Promise<void>;
  idle: () => Promise<void>;
}) {
  const snapshot = (id: SnapshotId) => {
    actions.checkScope(searchStage(id));
    return actions.snapshot(id);
  };
  await actions.sql('VACUUM ANALYZE;');
  await snapshot('W0');
  actions.checkScope('W1 Sends');
  const sustained = await actions.sends();
  await snapshot('W1');
  if (mode === 'formal') assert.ok(sustained, 'W1 Send not sustained under S1');
  actions.checkScope(modelLabel);
  await actions.model();
  await snapshot(modelLabel);
  await actions.idle();
  await snapshot('W3 IDLE');
  await actions.sql(`VACUUM ${heap};`, 'W3 VACUUM');
  await snapshot('W3 VACUUM');
  await actions.sql(`REINDEX INDEX CONCURRENTLY ${lookup};`, 'W3 REINDEX');
  await snapshot('W3 REINDEX');
}

import { parseArgs } from 'node:util';
import { breakdownQueue } from './breakdown-plan.ts';

const { values } = parseArgs({ options: {
  worktree: { type: 'string' }, 'harness-sha': { type: 'string' }, 'chain-dir': { type: 'string' }, 'host-busy': { type: 'string' },
} });
const { worktree, 'harness-sha': commit, 'chain-dir': chainDir, 'host-busy': hostBusy } = values;
if (!worktree || !commit || !chainDir || !hostBusy)
  throw new Error('Usage: node load/move/breakdown-queue.ts --worktree ABS --harness-sha FULL_SHA --chain-dir ABS --host-busy ABS');
console.log(JSON.stringify(breakdownQueue(worktree, commit, chainDir, hostBusy), null, 2));

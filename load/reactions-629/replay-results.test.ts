import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.ts';
import { replayResults, type Result } from './replay-results.ts';
import type { BlockResult } from './timed-block.ts';

test('cell a uses observed statement counts and requires independent round-trip evidence', () => {
  const pages = config.replay.timedRequestsPerBlock;
  const sample: BlockResult['samples'][number] = {
    ms: 2, positions: [],
    outcome: { surface: 'rest-50', status: 200, afterSeq: 1, throughSeq: 1, requested: 50, positions: [], transportError: false },
  };
  const blocks = (statementsPerPage: number): BlockResult[] => config.replay.blockOrder.map(() => ({
    samples: Array.from({ length: pages }, () => sample),
    requests: { status: 'PASS', incomplete: [] },
    maintenance: { status: 'PASS' },
    statements: { status: 'PASS', pages, statementCalls: pages * statementsPerPage, statementsPerPage,
      targetBuffers: pages, buffersPerPage: 1, background: {} },
  }));
  const input: Result = {
    cell: 'a', reactors: 0, label: 'hot-recent', surface: 'rest-50', timelineP95Ms: 2, blocks: { A: blocks(5), B: blocks(6) },
  };
  const [result] = replayResults([input]);
  assert.equal(result.A.statementsPerPage, 5);
  assert.equal(result.B.statementsPerPage, 6);
  assert.deepEqual(result.verdict, { status: 'INVALID', missing: ['protocolStepsPerRequest'], failed: ['statementsPerPage'] });

  const cached = { parse: 0, bind: 5, execute: 5, simple: 2 };
  const fresh = { ...cached, parse: 1 };
  const counts = [fresh, ...Array.from({ length: pages - 1 }, () => cached)];
  const matched: Result = { ...input, blocks: { A: blocks(5), B: blocks(5) }, protocolRequests: { A: counts, B: counts } };
  assert.equal(replayResults([matched])[0].verdict.status, 'PASS');
  assert.deepEqual(replayResults([{ ...input, protocolRequests: matched.protocolRequests }])[0].verdict,
    { status: 'FAIL', missing: [], failed: ['statementsPerPage'] });
  const reordered = [...counts.slice(1), fresh];
  assert.deepEqual(replayResults([{ ...matched, protocolRequests: { A: counts, B: reordered } }])[0].verdict,
    { status: 'INVALID', missing: [], failed: ['protocolStepsPerRequest'] });
});

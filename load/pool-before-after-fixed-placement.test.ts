import assert from 'node:assert/strict';
import test from 'node:test';
import { requireFixedHost } from './pool-before-after-fixed-placement.ts';
import { fixedSequence } from './pool-before-after-fixed-limits.ts';
import { sequence } from './pool-before-after-summary.ts';

test('Part 2 requires Linux and an Ubuntu release record',async ()=>{
  await assert.rejects(requireFixedHost('darwin',async ()=>{throw new Error('must not read');}),/requires the prepared Ubuntu Linux host/);
  await assert.rejects(requireFixedHost('linux',async ()=>'ID=debian\nID_LIKE=ubuntu'),/requires Ubuntu/);
  assert.equal(await requireFixedHost('linux',async ()=>'NAME="Ubuntu"\nID=ubuntu\n'),'ubuntu');
});

test('Part 2 schedules the same A cells as formal, once per scenario for each repetition',()=>{
  assert.deepEqual(fixedSequence(),[
    {scenario:'send',pair:1,arm:'A'},{scenario:'mixed',pair:1,arm:'A'},
    {scenario:'send',pair:2,arm:'A'},{scenario:'mixed',pair:2,arm:'A'},
    {scenario:'send',pair:3,arm:'A'},{scenario:'mixed',pair:3,arm:'A'},
  ]);
  const ordered=(cells:ReturnType<typeof sequence>)=>cells.map(c=>[c.scenario,c.pair,c.arm].join(',')).sort();
  assert.deepEqual(ordered(fixedSequence()),ordered(sequence('formal').filter(c=>c.arm==='A')));
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnosticACommit, parseArgs } from './pool-before-after-args.ts';

const out = '/tmp/pool-before-after';
const aCommit = 'fa1790bbb2338333be7a4ebb615abf497425e82e';
const outputArgs = ['--out', out];
const commitArgs = ['--a-commit', aCommit];

test('accepts a full A commit in rehearsal mode', () => {
  assert.deepEqual(parseArgs(['--rehearsal', ...commitArgs, ...outputArgs]), { out, mode: 'rehearsal', aCommit });
});

test('accepts a full A commit in formal mode', () => {
  assert.deepEqual(parseArgs([...outputArgs, ...commitArgs]), { out, mode: 'formal', aCommit });
});

test('requires an A commit in rehearsal mode', () => {
  assert.throws(() => parseArgs([...outputArgs, '--rehearsal']), /--a-commit is required in rehearsal mode/);
});

test('requires an A commit in formal mode', () => {
  assert.throws(() => parseArgs(outputArgs), /--a-commit is required in formal mode/);
});

test('accepts smoke without an A commit', () => {
  assert.deepEqual(parseArgs([...outputArgs, '--smoke']), { out, mode: 'smoke' });
});

test('rejects an A commit in smoke mode', () => {
  assert.throws(() => parseArgs([...outputArgs, '--smoke', ...commitArgs]), /--smoke does not accept --a-commit/);
});

for (const [label, sha] of [
  ['a short SHA', aCommit.slice(0, 7)],
  ['an uppercase SHA', aCommit.toUpperCase()],
  ['a non-hex SHA', `g${aCommit.slice(1)}`],
  ['a SHA with trailing whitespace', `${aCommit}\n`],
]) {
  test(`rejects ${label}`, () => {
    assert.throws(() => parseArgs([...outputArgs, '--a-commit', sha]), /exactly 40 lowercase hexadecimal characters/);
  });
}

test('rejects B as the A commit', () => {
  const bCommit = '956f91e17138dbdd710cca1e21aa05913773f2c2';
  assert.throws(() => parseArgs([...outputArgs, '--a-commit', bCommit]), /--a-commit must differ from B/);
});

test('rejects unknown arguments', () => {
  assert.throws(() => parseArgs([...outputArgs, ...commitArgs, '--b-commit', aCommit]), /Unknown argument: --b-commit/);
});

test('rejects smoke combined with rehearsal', () => {
  assert.throws(() => parseArgs([...outputArgs, '--smoke', '--rehearsal']), /--smoke and --rehearsal cannot be combined/);
});

test('rejects an A commit flag with no value', () => {
  assert.throws(() => parseArgs([...outputArgs, '--a-commit', '--rehearsal']), /--a-commit requires a value/);
});

test('rejects two A commit flags', () => {
  assert.throws(() => parseArgs([...outputArgs, ...commitArgs, ...commitArgs]), /Duplicate --a-commit/);
});

test('A mixed stages require diagnostic mode, explicit hooks and the pinned A', () => {
  const matrix = ['--matrix','server-stages-a-mixed'];
  const pinned = [...outputArgs,'--a-commit',diagnosticACommit];
  for (const mode of [[],['--check'],['--smoke'],['--rehearsal']]) {
    assert.throws(() => parseArgs([...pinned,...matrix,...mode]),/requires --diagnostic/);
  }
  assert.throws(() => parseArgs([...pinned,...matrix,'--diagnostic']),/requires explicit --stage-hooks/);
  const flags = [...matrix,'--diagnostic','--stage-hooks'];
  assert.throws(() => parseArgs([...outputArgs,...commitArgs,...flags]),new RegExp(`requires --a-commit ${diagnosticACommit}`));
  assert.throws(() => parseArgs([...pinned,...flags,'--matrix','server-stages']),/specified once/);
  assert.deepEqual(parseArgs([...pinned,...flags]),{out,mode:'diagnostic',aCommit:diagnosticACommit,serverStagesAMixed:true,stageHooks:true});
});

test('fixed limits requires one explicit A commit and refuses non-evidence options',()=>{
  assert.deepEqual(parseArgs([...outputArgs,...commitArgs,'--fixed-limits']),{out,mode:'fixed-limits',aCommit});
  assert.throws(()=>parseArgs([...outputArgs,'--fixed-limits']),/--a-commit is required in fixed-limits mode/);
  for (const flag of ['--diagnostic','--check','--smoke','--stage-hooks','--legacy-placement']) {
    assert.throws(()=>parseArgs([...outputArgs,...commitArgs,'--fixed-limits',flag]));
  }
});

test('accepts only the fixed-limits and rehearsal mode combination, in either order',()=>{
  const flags=['--fixed-limits','--rehearsal','--smoke','--diagnostic','--check'];
  const args=[...outputArgs,...commitArgs];
  const expected={out,mode:'fixed-limits-rehearsal',aCommit};
  for (const [i,first] of flags.entries()) for (const second of flags.slice(i+1)) {
    for (const pair of [[first,second],[second,first]]) {
      if (i===0 && second==='--rehearsal') assert.deepEqual(parseArgs([...pair,...args]),expected);
      else assert.throws(()=>parseArgs([...pair,...args]),/cannot be combined/);
    }
  }
  for (const third of flags.slice(2)) assert.throws(
    ()=>parseArgs([flags[0],third,...args,flags[1]]),/cannot be combined/);
  assert.throws(()=>parseArgs([...outputArgs,...flags.slice(0,2)]),/--a-commit is required/);
  assert.throws(()=>parseArgs([...args,...flags.slice(0,2),'--legacy-placement']),/require --diagnostic/);
  assert.throws(()=>parseArgs([...args,'--fixed-limits-rehearsal']),/Unknown argument/);
});

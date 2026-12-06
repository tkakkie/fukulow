import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatedGeneratorCommand, generatorPlacementEnd, generatorShortfall, removeWorkloadContainer, saveGeneratorExit } from './pool-before-after-generator.ts';

test('stops once at the first complete k6 VU warning for a configured lane', () => {
  // Both raw warning lines were emitted to stderr by mixed-B-signin in the December 6 #519 batch.
  const sendWarning = 'Insufficient VUs, reached 1414 active VUs and cannot initialize more';
  const readWarning = 'Insufficient VUs, reached 2827 active VUs and cannot initialize more';
  const inspect = generatorShortfall([1414,2827]);
  assert.equal(inspect('Insufficient VUs, reached 22 active VUs and cannot initialize more\n'),undefined);
  assert.equal(inspect(`unrelated ${sendWarning}\n`),undefined);
  assert.equal(inspect(sendWarning.slice(0,7)),undefined);
  assert.equal(inspect(sendWarning.slice(7)),undefined);
  const result = inspect('\r\n');
  assert.equal(result?.reason,'target load not generated');
  assert.equal(result?.signal,sendWarning);
  assert.equal(result?.ceiling,1414);
  assert.equal(inspect(readWarning+'\n'),undefined);
  assert.equal(generatorShortfall([1414,2827])(readWarning+'\n')?.ceiling,2827);
});

test('detects the raw placement-end line in accumulated k6 stderr', () => {
  assert.ok(gatedGeneratorCommand.includes('--log-format=raw'));
  // The December 6 #519 batch emitted these lines to stderr in send-A-14-2-4.
  const firstChunk = 'POOL_START 1796540836680\nPOOL_PLACE';
  assert.equal(generatorPlacementEnd.test(firstChunk),false);
  assert.equal(generatorPlacementEnd.test(firstChunk+'MENT_END\n'),true);
  assert.equal(generatorPlacementEnd.test('POOL_RESULT {"marker":"POOL_PLACEMENT_END"}\n'),false);
});

test('generator exit evidence distinguishes an OOM kill from other exits', (t) => {
  const dir = mkdtempSync(join(tmpdir(),'pool-generator-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  for (const [exitCode,oomKilled] of [[137,true],[137,false],[0,false]] as const) {
    saveGeneratorExit(dir,(...args) => {
      assert.deepEqual(args,['container','inspect','--format',
        '{"exitCode":{{.State.ExitCode}},"oomKilled":{{.State.OOMKilled}}}','generator']);
      return JSON.stringify({exitCode,oomKilled});
    },'generator',exitCode);
    assert.deepEqual(JSON.parse(readFileSync(join(dir,'generator-exit.json'),'utf8')),
      {dockerRunExitCode:exitCode,exitCode,oomKilled});
  }
});

test('generator exit evidence retains the Docker run code when inspection fails', (t) => {
  const dir = mkdtempSync(join(tmpdir(),'pool-generator-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  saveGeneratorExit(dir,() => {throw new Error('No such container');},'generator',125);
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'generator-exit.json'),'utf8')),
    {dockerRunExitCode:125,exitCode:null,oomKilled:null,inspectError:'Could not read Docker container exit state'});
});

test('failed generator removal is tolerated only when Docker confirms the container is gone', () => {
  const removalError = new Error('Removal failed');
  for (const listed of ['', 'container-id']) {
    const calls: string[][] = [];
    const remove = () => removeWorkloadContainer((...args) => {
      calls.push(args);
      if (args[0] === 'rm') throw removalError;
      return listed;
    },'generator');
    if (listed) assert.throws(remove,removalError);
    else assert.doesNotThrow(remove);
    assert.deepEqual(calls,[['rm','-f','generator'],
      ['container','ls','--all','--quiet','--filter','name=^/generator$']]);
  }
});

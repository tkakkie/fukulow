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

test('detects a complete raw placement-end line across every chunk boundary', () => {
  assert.ok(gatedGeneratorCommand.includes('--log-format=raw'));
  for (const marker of ['POOL_PLACEMENT_END\n','POOL_PLACEMENT_END\r\n']) {
    assert.equal(generatorPlacementEnd()(marker),true);
    for (let split=0; split<marker.length; split++) {
      const inspect = generatorPlacementEnd();
      assert.equal(inspect('POOL_START 1796540836680\n'+marker.slice(0,split)),false);
      assert.equal(inspect(marker.slice(split)+'next log line\n'),true);
    }
  }
});

test('scans storm-sized stderr without mistaking a partial line for the end marker', () => {
  const inspect = generatorPlacementEnd();
  for (let i=0; i<46_320; i++) {
    assert.equal(inspect(`synthetic storm line ${i}: `+'x'.repeat(64)+'\n'),false);
  }
  assert.equal(inspect('POOL_RESULT {"marker":"POOL_PLACEMENT_END"}\n'),false);
  assert.equal(inspect('x'.repeat(1_000_000)+'POOL_PLACEMENT_END'),false);
  assert.equal(inspect('\nPOOL_PLACEMENT_END_suffix\nPOOL_PLACE'),false);
  assert.equal(inspect('MENT_END\r'),false);
  assert.equal(inspect('\n'),true);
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

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeGenerator, saveGeneratorExit } from './pool-before-after-generator.ts';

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
    const remove = () => removeGenerator((...args) => {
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

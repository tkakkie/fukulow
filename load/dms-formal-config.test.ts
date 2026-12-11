import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { readConfig, readRunConfig } from './dms-formal-config.ts';
import { checkout, temporary, testImage } from './dms-formal-run-fixture.ts';
import { localImagePins } from './dms-formal-images.ts';

function env(path:string, extra='') {return `DM_FORMAL_APP=app-alias\nDM_FORMAL_DB=db-alias\nDM_FORMAL_GENERATOR=generator-alias\nDM_FORMAL_SHA=${'a'.repeat(40)}\nDM_FORMAL_OUTPUT=${path}/output\n${extra}`;}
test('private config refuses checkout, symlink, wide mode and existing output',t=>{
  const path=temporary(t), file=`${path}/private.env`;
  writeFileSync(file,env(path),{mode:0o600});
  assert.equal(readConfig(file,checkout).attempts,3);
  assert.equal(readConfig(file,checkout).mode,'formal');
  chmodSync(file,0o640);assert.throws(()=>readConfig(file,checkout),/0600/);chmodSync(file,0o600);
  writeFileSync(file,env(path).replace(`${path}/output`,`${checkout}/output`));assert.throws(()=>readConfig(file,checkout),/outside checkout/);
  writeFileSync(file,env(path));mkdirSync(`${path}/output`);assert.throws(()=>readConfig(file,checkout),/must be new/);
  const inside=`${checkout}/.formal-test-${process.pid}.env`;writeFileSync(inside,env(path),{mode:0o600});t.after(()=>rmSync(inside,{force:true}));
  assert.throws(()=>readConfig(inside,checkout),/outside checkout/);
  symlinkSync(inside,`${path}/linked.env`);assert.throws(()=>readConfig(`${path}/linked.env`,checkout),/outside checkout/);
});
test('config has no ambient env fallback, rejects unsafe aliases, short SHA and too few formal attempts',t=>{
  const path=temporary(t),file=`${path}/private.env`;
  for(const extra of ['DM_FORMAL_ATTEMPTS=1\n','DM_FORMAL_MODE=invalid\n','DM_FORMAL_SCENARIO=unknown\n','DM_FORMAL_UNKNOWN=x\n']) {writeFileSync(file,env(path,extra),{mode:0o600});assert.throws(()=>readConfig(file,checkout));}
  for(const value of [env(path).replace('app-alias','-oProxyCommand=bad'),env(path).replace('a'.repeat(40),'abcd')]) {writeFileSync(file,value);assert.throws(()=>readConfig(file,checkout));}
  writeFileSync(file,env(path,'DM_FORMAL_MODE=smoke\nDM_FORMAL_ATTEMPTS=1\n'));assert.equal(readConfig(file,checkout).attempts,1);
});
test('config validates deadline timezone and raw opt-in',t=>{
  const path=temporary(t),file=path+'/config.env';
  for(const extra of ['DM_FORMAL_DEADLINE=invalid\n','DM_FORMAL_DEADLINE=2000-01-01T00:00:00Z\n','DM_FORMAL_DOWNLOAD_RAW=yes\n']) {
    writeFileSync(file,env(path,extra),{mode:0o600});assert.throws(()=>readConfig(file,checkout));
  }
  const future=new Date(Date.now()+14*3600000).toISOString();
  writeFileSync(file,env(path,'DM_FORMAL_DEADLINE='+future+'\nDM_FORMAL_DOWNLOAD_RAW=1\n'));
  assert.equal(readConfig(file,checkout).deadline,Date.parse(future));assert.equal(readConfig(file,checkout).downloadRaw,true);
});

test('config takes pool layout from the run input without a default', t => {
  const path = temporary(t), file = path+'/config.env';
  writeFileSync(file, env(path), {mode:0o600});
  assert.equal(readConfig(file, checkout).poolLayout, undefined);
  for (const layout of ['single', 'split']) {
    writeFileSync(file, env(path, `DM_FORMAL_POOL_LAYOUT=${layout}\n`));
    assert.equal(readConfig(file, checkout).poolLayout, layout);
  }
  writeFileSync(file, env(path, 'DM_FORMAL_POOL_LAYOUT=auto\n'));
  assert.throws(() => readConfig(file, checkout), /DM_FORMAL_POOL_LAYOUT must be single or split/);
});

test('scenario config selects main, held200 and explicit deferred stubs',t=>{
  const path=temporary(t),file=path+'/private.env';
  for(const scenario of ['main','held200','hot-DM','pool-overhead']) {
    writeFileSync(file,env(path,`DM_FORMAL_SCENARIO=${scenario}\n${scenario==='pool-overhead'?'DM_FORMAL_REVIEWED_PATCH_SHA256='+createHash('sha256').update(readFileSync(checkout+'/load/pool-overhead-baseline.patch')).digest('hex')+'\n':''}`),{mode:0o600});
    assert.equal(readConfig(file,checkout).scenario,scenario);
  }
});
test('seed diagnostic CLI accepts only local pool-overhead at pair scale with a formal fixture', t => {
  const path=temporary(t), file=path+'/config.env';
  const patch='DM_FORMAL_REVIEWED_PATCH_SHA256='+'a'.repeat(64)+'\n';
  const overhead='DM_FORMAL_SCENARIO=pool-overhead\n'+patch;
  const local='DM_FORMAL_TARGET=local\n';
  writeFileSync(file,env(path,local+overhead),{mode:0o600});
  assert.equal(readRunConfig([file],checkout).seedDiagnostic,undefined);
  assert.equal(readRunConfig([file,'--pilot'],checkout).pilot,true);
  const diagnostic=readRunConfig([file,'--seed-diagnostic'],checkout);
  assert.equal(diagnostic.seedDiagnostic,true);
  assert.equal(diagnostic.pilot,false);
  assert.equal(diagnostic.loadScale,'1/25');
  assert.throws(()=>readRunConfig([file,'--pilot','--seed-diagnostic'],checkout),/Expected/);
  // The baseline arm is the same seed diagnostic run with the instrumentation off.
  const baselineArm=readRunConfig([file,'--seed-diagnostic-baseline'],checkout);
  assert.deepEqual([baselineArm.seedDiagnostic,baselineArm.seedBaseline,baselineArm.loadScale,baselineArm.pilot],[true,true,'1/25',false]);
  assert.equal(diagnostic.seedBaseline,undefined);
  for (const extra of [overhead,local+'DM_FORMAL_SCENARIO=smoke\nDM_FORMAL_MODE=smoke\n',
    local+overhead+'DM_FORMAL_LOAD_SCALE=1/10\n',local+overhead+'DM_FORMAL_MODE=smoke\n']) {
    writeFileSync(file,env(path,extra));
    assert.throws(()=>readRunConfig([file,'--seed-diagnostic'],checkout),/requires/);
  }
});

test('the rehearsal options mark the same seed diagnostic arms; the full-size arms keep their current config', t => {
  const path=temporary(t), file=path+'/config.env', patch='a'.repeat(64);
  const overhead=`DM_FORMAL_SCENARIO=pool-overhead\nDM_FORMAL_REVIEWED_PATCH_SHA256=${patch}\n`, local='DM_FORMAL_TARGET=local\n';
  writeFileSync(file,env(path,local+overhead),{mode:0o600});
  // Pinned from the config reader at a17fc978: the full-size instrumented and baseline arms.
  const full={seedDiagnostic:true,pilotImage:undefined,target:'local',loadScale:'1/25',
    limits:{appCpu:2,appMemory:'2g',dbCpu:2,dbMemory:'4g',generatorCpu:1,generatorMemory:'1g'},pilot:false,pilotSeconds:60,
    reviewedPatchSha256:patch,app:'app',db:'db',generator:'generator',sha:'a'.repeat(40),output:realpathSync(path)+'/output',
    mode:'formal',scenario:'pool-overhead',attempts:3,deadline:undefined,downloadRaw:false};
  assert.deepEqual(readRunConfig([file,'--seed-diagnostic'],checkout),full);
  assert.deepEqual(readRunConfig([file,'--seed-diagnostic-baseline'],checkout),{...full,seedBaseline:true});
  assert.deepEqual(readRunConfig([file,'--seed-diagnostic-rehearsal'],checkout),{...full,seedRehearsal:true});
  assert.deepEqual(readRunConfig([file,'--seed-diagnostic-baseline-rehearsal'],checkout),{...full,seedBaseline:true,seedRehearsal:true});
  assert.throws(()=>readRunConfig([file,'--rehearsal'],checkout),/Expected .*1 Organization, 5 Message batches \(125000 Messages\)/);
  assert.throws(()=>readRunConfig([file,'--seed-diagnostic','--seed-diagnostic-rehearsal'],checkout),/Expected/);
  // The rehearsal has the seed diagnostic's own conditions: local pool-overhead, a formal fixture and load scale 1/25.
  for (const extra of [overhead,local+'DM_FORMAL_SCENARIO=smoke\nDM_FORMAL_MODE=smoke\n',local+overhead+'DM_FORMAL_LOAD_SCALE=1/10\n',local+overhead+'DM_FORMAL_MODE=smoke\n']) {
    writeFileSync(file,env(path,extra));
    for(const option of ['--seed-diagnostic-rehearsal','--seed-diagnostic-baseline-rehearsal'])assert.throws(()=>readRunConfig([file,option],checkout),/requires/);
  }
});

test('preparation is explicit and accepts the matching local arm option without an image pin', t => {
  const path=temporary(t),file=path+'/config.env';
  writeFileSync(file,env(path),{mode:0o600});
  assert.throws(()=>readRunConfig([file,'--prepare-image'],checkout),/local target/);
  writeFileSync(file,env(path,`DM_FORMAL_TARGET=local\nDM_FORMAL_SCENARIO=pool-overhead\nDM_FORMAL_REVIEWED_PATCH_SHA256=${'a'.repeat(64)}\n`));
  assert.equal(readRunConfig([file,'--prepare-image'],checkout).prepareImage,true);
  assert.equal(readRunConfig([file,'--prepare-image','--pilot'],checkout).pilot,true);
  assert.equal(readRunConfig([file,'--prepare-image','--seed-diagnostic'],checkout).seedDiagnostic,true);
  assert.throws(()=>readRunConfig([file,'--prepare-image','--pilot','--seed-diagnostic'],checkout),/Expected/);
  const runConfig=readRunConfig([file,'--seed-diagnostic'],checkout);
  assert.equal(runConfig.prepareImage,undefined);
  assert.throws(()=>localImagePins(runConfig),/DM_FORMAL_IMAGE_ID/);
});

test('the start-space option must be used by itself', t => {
  const path = temporary(t), file = `${path}/config.env`;
  writeFileSync(file, env(path, `DM_FORMAL_TARGET=local\nDM_FORMAL_SCENARIO=pool-overhead\nDM_FORMAL_REVIEWED_PATCH_SHA256=${'a'.repeat(64)}\n`), { mode: 0o600 });
  assert.deepEqual(readRunConfig([file, '--check-start-space'], checkout), {
    ...readRunConfig([file], checkout), checkStartSpace: true,
  });
  for (const option of ['--pilot', '--prepare-image', '--seed-diagnostic']) {
    assert.throws(() => readRunConfig([file, '--check-start-space', option], checkout), /Expected/);
    assert.throws(() => readRunConfig([file, option, '--check-start-space'], checkout), /Expected/);
  }
});

test('formal comparisons accept separate full local image pins; B7 and pilots use one pin', t => {
  const path=temporary(t),file=path+'/config.env',patch='a'.repeat(64);
  const base=`DM_FORMAL_TARGET=local\nDM_FORMAL_SCENARIO=pool-overhead\nDM_FORMAL_REVIEWED_PATCH_SHA256=${patch}\n`;
  const candidate=`DM_FORMAL_IMAGE_ID=${testImage.imageId}\n`;
  const baseline={revision:'b'.repeat(40),imageId:'sha256:'+'2'.repeat(64)};
  const pins=`DM_FORMAL_BASELINE_SHA=${baseline.revision}\nDM_FORMAL_BASELINE_IMAGE_ID=${baseline.imageId}\n`;
  writeFileSync(file,env(path,base+candidate+pins),{mode:0o600});
  assert.deepEqual(localImagePins(readRunConfig([file],checkout)),{candidate:testImage,baseline});
  assert.throws(()=>readRunConfig([file,'--seed-diagnostic'],checkout),/Baseline image pins/);
  assert.throws(()=>readRunConfig([file,'--pilot'],checkout),/Baseline image pins/);
  writeFileSync(file,env(path,base+candidate));
  assert.throws(()=>localImagePins(readRunConfig([file],checkout)),/DM_FORMAL_BASELINE_IMAGE_ID/);
  for (const option of ['--seed-diagnostic','--seed-diagnostic-baseline','--pilot']) {
    assert.deepEqual(localImagePins(readRunConfig([file,option],checkout)),{candidate:testImage});
  }
  writeFileSync(file,env(path,base+'DM_FORMAL_IMAGE_ID=app:tag\n'));
  assert.throws(()=>readRunConfig([file,'--pilot'],checkout),/immutable local image ID/);
  writeFileSync(file,env(path,base+`DM_FORMAL_PILOT_IMAGE=${testImage.imageId}\n`));
  assert.deepEqual(localImagePins(readRunConfig([file,'--pilot'],checkout)),{candidate:testImage});
});

test('formal rehearsal is explicit, fixed to the passing pilot pins, workload and one pair', async t => {
  const { rehearsalPatch, rehearsalSha } = await import('./dms-formal-rehearsal.ts');
  const path = temporary(t), file = path+'/config.env';
  const base = env(path, 'DM_FORMAL_TARGET=local\nDM_FORMAL_SCENARIO=pool-overhead\n' +
    `DM_FORMAL_REVIEWED_PATCH_SHA256=${rehearsalPatch}\n`).replace('a'.repeat(40),rehearsalSha);
  writeFileSync(file,base,{mode:0o600});
  const flag = '--formal-rehearsal';
  const config = readRunConfig([file,flag],checkout);
  assert.deepEqual([config.formalRehearsal,config.attempts,config.mode,config.loadScale,config.pilotSeconds],
    [true,1,'formal','1/25',30]);
  assert.equal(config.pilot,false);
  assert.equal(config.seedRehearsal,undefined);
  assert.equal(readRunConfig([file,'--prepare-image',flag],checkout).prepareImage,true);
  assert.equal(readRunConfig([file,'--check-start-space',flag],checkout).checkStartSpace,true);
  assert.equal(readRunConfig([file],checkout).formalRehearsal,undefined);
  for (const option of ['--pilot','--seed-diagnostic','--seed-diagnostic-baseline','--seed-diagnostic-rehearsal',
    '--seed-diagnostic-baseline-rehearsal','--rehearsal','--smoke',flag]) {
    for (const flags of [[flag,option],[option,flag],['--prepare-image',flag,option],['--check-start-space',flag,option]])
      assert.throws(()=>readRunConfig([file,...flags],checkout),/Expected/);
  }
  assert.throws(()=>readRunConfig([file,'--rehearsal'],checkout),/Expected/);
  for (const extra of ['DM_FORMAL_MODE=smoke','DM_FORMAL_MODE=rehearsal','DM_FORMAL_ATTEMPTS=3',
    'DM_FORMAL_LOAD_SCALE=1/50','DM_FORMAL_PILOT_SECONDS=31','DM_FORMAL_GENERATOR_CPU=2',
    'DM_FORMAL_BASELINE_SHA='+'b'.repeat(40)]) {
    writeFileSync(file,base+extra+'\n');
    assert.throws(()=>readRunConfig([file,flag],checkout),extra);
  }
  for (const text of [base.replace(rehearsalSha,'b'.repeat(40)),base.replace(rehearsalPatch,'b'.repeat(64)),
    base.replace('TARGET=local','TARGET=ssh')]) {
    writeFileSync(file,text);
    assert.throws(()=>readRunConfig([file,flag],checkout),/requires/);
  }
  const baselineId='sha256:'+'2'.repeat(64);
  writeFileSync(file,base+`DM_FORMAL_IMAGE_ID=${testImage.imageId}\nDM_FORMAL_BASELINE_IMAGE_ID=${baselineId}\n`);
  assert.deepEqual(localImagePins(readRunConfig([file,flag],checkout)),{
    candidate:{...testImage,revision:rehearsalSha},
    baseline:{imageId:baselineId,revision:rehearsalSha,patchSha256:rehearsalPatch},
  });
});

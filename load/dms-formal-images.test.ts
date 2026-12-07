import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Config } from './dms-formal-config.ts';
import type { Command } from './dms-formal-exec.ts';
import { baselinePatchLabel, localDockerArgs, localImagePins, revisionLabel, verifyImage, verifyLocalImages } from './dms-formal-images.ts';
import { prepareBuildArgs, prepareImages } from './dms-formal-prepare.ts';
import { imageArms, run } from './dms-formal-run.ts';
import { GiB } from './dms-formal-storage.ts';
import { checkout, inspectImage, temporary, testImage } from './dms-formal-run-fixture.ts';

const baseline={revision:'b'.repeat(40),imageId:'sha256:'+'2'.repeat(64)};
const patchPath=checkout+'/load/pool-overhead-baseline.patch';
const patch=createHash('sha256').update(readFileSync(patchPath)).digest('hex');
const comparison:Config={
  target:'local', app:'app', db:'db', generator:'generator', scenario:'pool-overhead', mode:'formal', attempts:3,
  sha:testImage.revision, imageId:testImage.imageId, baselineSha:baseline.revision, baselineImageId:baseline.imageId,
  reviewedPatchSha256:patch, output:'',
};

test('image inspect must return the pinned ID and OCI revision',async()=>{
  for (const [actual, error] of [
    [testImage, undefined],
    [{...testImage,imageId:baseline.imageId}, /ID mismatch/],
    [{...testImage,revision:baseline.revision}, /revision mismatch/],
    [undefined, /missing/],
  ] as const) {
    const verification=verifyImage(async command=>{
      assert.equal(command.program,'docker');
      assert.deepEqual(command.args,['image','inspect',testImage.imageId]);
      return actual?{code:0,stdout:JSON.stringify(inspectImage(actual))}:{code:1,stdout:''};
    },testImage);
    if(error)await assert.rejects(verification,error);
    else await verification;
  }
});

test('A/B pins resolve to their respective image IDs and revisions in all six planned arms',async()=>{
  const commands:string[][]=[];
  const pins=await verifyLocalImages(async command=>{
    commands.push(command.args);
    const pin=command.args[2]===baseline.imageId?baseline:testImage;
    return {code:0,stdout:JSON.stringify(inspectImage(pin))};
  },comparison);
  assert.deepEqual(commands,[['image','inspect',testImage.imageId],['image','inspect',baseline.imageId]]);
  const plan={diagnostic:false,baseline:false,pilot:false,totalArms:6};
  assert.deepEqual(imageArms(pins,plan),['B','C','C','B','B','C'].map((arm,index)=>({attempt:index+1,arm,...(arm==='B'?baseline:testImage)})));
  assert.throws(()=>localImagePins({...comparison,baselineImageId:testImage.imageId}),/distinct image IDs/);
  await assert.rejects(verifyLocalImages(async command=>{
    const pin=command.args[2]===baseline.imageId?{...baseline,revision:testImage.revision}:testImage;
    return {code:0,stdout:JSON.stringify(inspectImage(pin))};
  },comparison),/revision mismatch/);
});

test('same-revision pool overhead requires the reviewed patch provenance on the baseline',async()=>{
  const {baseline:pin}=localImagePins({...comparison,baselineSha:undefined});
  assert.deepEqual(pin,{revision:testImage.revision,imageId:baseline.imageId,patchSha256:patch});
  const images=inspectImage(pin!);
  await assert.rejects(verifyImage(async()=>({code:0,stdout:JSON.stringify(images)}),pin!),/baseline patch mismatch/);
  Object.assign(images[0].Config.Labels,{[baselinePatchLabel]:patch});
  await verifyImage(async()=>({code:0,stdout:JSON.stringify(images)}),pin!);
  assert.ok(prepareBuildArgs('source','tag',pin!).includes(`${baselinePatchLabel}=${patch}`));
});

test('a local A/B mismatch fails setup before any service, seed or sampling command',async t=>{
  const output=temporary(t)+'/output';
  const commands:string[][]=[];
  await assert.rejects(run({...comparison,output},{
    startSpace:{platform:'darwin',freeBytes:()=>300*GiB},
    on:()=>{},off:()=>{},transfer:async()=>{throw new Error('Unexpected transfer');},
    exec:async command=>{
      assert.equal(command.program,'docker');
      commands.push(command.args);
      return command.args[2]===baseline.imageId?{code:1,stdout:''}:{code:0,stdout:JSON.stringify(inspectImage())};
    },
  }),/Prepared image is missing/);
  assert.deepEqual(commands,[['image','inspect',testImage.imageId],['image','inspect',baseline.imageId]]);
  for(const name of ['failure','status'])assert.equal(JSON.parse(readFileSync(`${output}/${name}.json`,'utf8')).outcome,'setup-failure');
});

test('only preparation builds online from detached revisions and returns their pins',async t=>{
  const output=temporary(t)+'/output';
  const config={...comparison,output,prepareImage:true};
  const commands:Command[]=[],revisions=new Map<string,string>(),built=new Map<string,typeof testImage>(),tags=new Map<string,string>();
  const exec=async (command:Command)=>{
    commands.push(command);
    const {program,args}=command;
    if(program==='git' && args[0]==='clone') {
      const dest=args.at(-1)!;
      mkdirSync(dest);
      writeFileSync(dest+'/Dockerfile',readFileSync(checkout+'/Dockerfile'));
    } else if(program==='git' && args[2]==='checkout') {
      assert.equal(args[3],'--detach');
      revisions.set(args[1],args[4]);
    } else if(program==='git' && args[2]==='rev-parse') {
      return {code:0,stdout:revisions.get(args[1])!};
    } else if(program==='docker' && args[0]==='build') {
      assert.ok(args.includes('--load') && args.includes('--network=default') && args.includes('--pull=true'));
      const pin=revisions.get(args.at(-1)!)===testImage.revision?testImage:baseline;
      assert.ok(args.includes(`${revisionLabel}=${pin.revision}`));
      built.set(pin.imageId,pin);
      tags.set(args[args.indexOf('-t')+1],pin.imageId);
      return {code:0,stdout:'build output is independent of the local image ID'};
    } else if(program==='docker' && args[0]==='image') {
      if(args[2]==='--format')return {code:0,stdout:tags.get(args.at(-1)!)!};
      return {code:0,stdout:JSON.stringify(inspectImage(built.get(args[2])!))};
    } else assert.equal(args[0],'pull');
    return {code:0,stdout:''};
  };
  assert.deepEqual(await prepareImages(config,checkout,exec,undefined,{platform:'darwin',freeBytes:()=>300*GiB}),{candidate:testImage,baseline});
  assert.deepEqual([...revisions.values()],[testImage.revision,baseline.revision]);
  assert.equal(commands.filter(({args})=>args[0]==='build').length,2);
  assert.equal(commands.filter(({args})=>args[0]==='pull').length,2);
  assert.equal(existsSync(output),false);
  await assert.rejects(run(config),/Use image preparation/);
  for(const command of ['build','buildx','pull']) assert.throws(()=>localDockerArgs([command]),/prepared images only/);
  assert.deepEqual(localDockerArgs(['run','--network=none',testImage.imageId]),['run','--pull=never','--network=none',testImage.imageId]);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Config } from './dms-formal-config.ts';
import type { Command } from './dms-formal-exec.ts';
import { baselinePatchLabel, localDockerArgs, localImagePins, revisionLabel, ubuntuHostLabel, verifyImage, verifyLocalImages } from './dms-formal-images.ts';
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

test('Ubuntu pins carry the local host and platform on both arms', async () => {
  const machine='a'.repeat(64);
  const inspect=(command:Command, host:string|undefined, architecture='amd64')=>{
    const pin=command.args[2]===baseline.imageId?baseline:testImage;
    const [image]=inspectImage(pin);
    if(host!==undefined)Object.assign(image!.Config.Labels,{[ubuntuHostLabel]:host});
    return {code:0,stdout:JSON.stringify([{...image,Os:'linux',Architecture:architecture}])};
  };
  const pins=await verifyLocalImages(async command=>inspect(command,machine),comparison,undefined,undefined,machine);
  assert.equal(pins.candidate.ubuntuMachine,machine);
  assert.equal(pins.baseline?.ubuntuMachine,machine);
  for(const wrong of [undefined,'b'.repeat(64)]) {
    await assert.rejects(verifyLocalImages(async command=>inspect(command,command.args[2]===baseline.imageId?wrong:machine),
      comparison,undefined,undefined,machine),/host mismatch/);
  }
  await assert.rejects(verifyLocalImages(async command=>inspect(command,machine,'arm64'),
    comparison,undefined,undefined,machine),/platform mismatch/);
  await assert.rejects(verifyLocalImages(async command=>inspect(command,machine),comparison),/host mismatch/);
});

test('Ubuntu preparation uses native Docker, binds the image pin and releases HOST-BUSY', async t => {
  const dir=temporary(t), output=dir+'/output', marker=dir+'/runs/HOST-BUSY', machine='a'.repeat(64);
  const config={...comparison,output,pilot:true,prepareImage:true};
  const commands:Command[]=[];
  const exec=async(command:Command)=>{
    commands.push(command);
    const {program,args}=command;
    if(program==='docker' && args[0]==='context')return {code:0,stdout:'unix:///run/docker.sock'};
    if(program==='git' && args.includes('--git-common-dir'))return {code:0,stdout:dir+'/.git'};
    assert.equal(existsSync(marker),true);
    if(program==='docker' && args[0]==='info')return {code:0,stdout:JSON.stringify({OSType:'linux',OperatingSystem:'Ubuntu 24.04',Architecture:'x86_64',CgroupVersion:'2',CgroupDriver:'systemd',SecurityOptions:[]})};
    if(program==='git' && args[0]==='clone') {
      const source=args.at(-1)!;
      assert.ok(source.startsWith(dir+'/dm-formal-prepare-'));
      mkdirSync(source);
      writeFileSync(source+'/Dockerfile',readFileSync(checkout+'/Dockerfile'));
    } else if(program==='git' && args[2]==='rev-parse')return {code:0,stdout:testImage.revision};
    else if(program==='docker' && args[0]==='build') {
      assert.equal(args[args.indexOf('--platform')+1],'linux/amd64');
      assert.ok(args.includes(`${ubuntuHostLabel}=${machine}`));
    } else if(program==='docker' && args[0]==='image') {
      if(args[2]==='--format')return {code:0,stdout:testImage.imageId};
      const [image]=inspectImage();
      Object.assign(image!.Config.Labels,{[ubuntuHostLabel]:machine});
      return {code:0,stdout:JSON.stringify([{...image,Os:'linux',Architecture:'amd64'}])};
    } else assert.ok(['ps','-C','pull'].includes(args[0]!));
    return {code:0,stdout:''};
  };
  assert.deepEqual(await prepareImages(config,checkout,exec,undefined,{platform:'linux',freeBytes:()=>0},()=>machine),
    {candidate:{...testImage,ubuntuMachine:machine}});
  assert.equal(commands.filter(({args})=>args[0]==='build').length,1);
  assert.equal(existsSync(marker),false);
  assert.equal(existsSync(output),false);
});

for (const formalRehearsal of [true, false]) {
  const mode = formalRehearsal ? 'rehearsal' : 'formal';
  test('prepareImages reads the reviewed baseline patch from ' + (formalRehearsal ? 'detached source' : 'checkout') + ' in ' + mode, async t => {
    const directory = temporary(t);
    const checkout = directory + '/checkout';
    const relativePatch = '/load/pool-overhead-baseline.patch';
    const checkoutPatch = 'patch in the working checkout';
    const sourcePatch = 'patch in the detached source';
    mkdirSync(checkout + '/load', { recursive: true });
    writeFileSync(checkout + relativePatch, checkoutPatch);
    const config = {
      ...comparison, output: directory + '/output', baselineSha: undefined, prepareImage: true, formalRehearsal,
      reviewedPatchSha256: createHash('sha256').update(formalRehearsal ? sourcePatch : checkoutPatch).digest('hex'),
    };
    const exec = async ({ program, args }: Command) => {
      const ok = (stdout = '') => ({ code: 0, stdout });
      if (program === 'docker') {
        if (args[0] === 'context') return ok('unix:///run/docker.sock');
        if (args[0] === 'info') return ok(JSON.stringify({
          OSType: 'linux', OperatingSystem: 'Ubuntu 24.04', Architecture: 'x86_64',
          CgroupVersion: '2', CgroupDriver: 'systemd', SecurityOptions: [],
        }));
        if (args[0] === 'ps' || args[0] === 'build') return ok();
        if (args[0] === 'image' && args[2] === '--format') return ok(testImage.imageId);
        if (args[0] === 'image') {
          const [image] = inspectImage();
          Object.assign(image.Config.Labels, { [ubuntuHostLabel]: 'a'.repeat(64) });
          return ok(JSON.stringify([{ ...image, Os: 'linux', Architecture: 'amd64' }]));
        }
      }
      if (program === 'git') {
        if (args.includes('--git-common-dir')) return ok(directory + '/.git');
        if (args[0] === 'clone') {
          const source = args.at(-1)!;
          mkdirSync(source + '/load', { recursive: true });
          writeFileSync(source + relativePatch, sourcePatch);
          return ok();
        }
        if (args[2] === 'checkout' || args[2] === 'show') return ok();
        if (args[2] === 'rev-parse') return ok(config.sha);
        if (args[2] === 'apply') {
          assert.ok(args[1].endsWith('/baseline'));
          const expected = (formalRehearsal ? args[1] : checkout) + relativePatch;
          assert.deepEqual(args.slice(2), ['apply', '--check', expected]);
          // The digest was checked before reaching this dry run.
          return { code: 23, stdout: '' };
        }
      }
      assert.fail('Unexpected command: ' + program + ' ' + args.join(' '));
    };
    await assert.rejects(prepareImages(config, checkout, exec, undefined, {
      platform: 'linux', freeBytes: () => 300 * GiB, dockerRoot: () => directory, device: () => 1,
    }, () => 'a'.repeat(64)), /git failed \(exit 23\)/);
  });
}

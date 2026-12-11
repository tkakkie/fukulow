import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { hash, snapshot, verifyManifest, verifyRuntime, extensions, packages, settings, resolveImage, postgresArguments, verifySession, sessionSettings, appSessionSettings, runKind, loadManifest, manifestFile, qualityMigrations } from './manifest.ts';
import { boundedCommand } from './bench.ts';

const frozen = snapshot();
const document = {sha256:hash(JSON.stringify(frozen)),frozen};
const recorded = (version: number) => JSON.parse(readFileSync(new URL(`./manifest-v${version}.json`,import.meta.url),'utf8'));
const b1V14 = 'manifest-b1-v14.json';
const b1V15 = 'manifest-b1-v15.json';
const b1V16 = 'manifest-b1-v16.json';
const b1V17 = 'manifest-b1-v17.json';
const b1V18 = 'manifest-b1-v18.json';
const b1V19 = 'manifest-b1-v19.json';
const b1V20 = 'manifest-b1-v20.json';
const b1V21 = 'manifest-b1-v21.json';
function pinnedB1V14() {
  const text = readFileSync(new URL(b1V14,import.meta.url),'utf8');
  assert.equal(hash(text),'b07db612f78adede8866468342147f1e8c4303175357b7be4c0e37dcb5147851');
  const v14 = JSON.parse(text);
  assert.equal(v14.sha256,'e0d5523163abce12661b22a9590e61c80ee56b99bfcc6ac605621cef5093f288');
  assert.equal(hash(JSON.stringify(v14.frozen)),v14.sha256);
  return v14.frozen as typeof frozen;
}
function pinnedB1V15() {
  const text = readFileSync(new URL(b1V15,import.meta.url),'utf8');
  assert.equal(hash(text),'aae45f61fa142d7661556d0967d3dc43147e142a1e8c76b247e81e4ab6a34f1c');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256,hash(JSON.stringify(doc.frozen)));
  return doc.frozen as typeof frozen;
}
function pinnedB1V16() {
  const text = readFileSync(new URL(b1V16,import.meta.url),'utf8');
  assert.equal(hash(text),'641d2e8a0d3ad0793602ac53ba036a334a1b98ef59dc741b58474e6f17f140e3');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256,hash(JSON.stringify(doc.frozen)));
  return doc.frozen as typeof frozen;
}
function pinnedB1V17() {
  const text = readFileSync(new URL(b1V17,import.meta.url),'utf8');
  assert.equal(hash(text),'3e6eb6e4b821256fdb274f14d468986b5733fd263321614eec9764a513867824');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256,hash(JSON.stringify(doc.frozen)));
  return doc.frozen as typeof frozen;
}
function pinnedB1V18() {
  const text = readFileSync(new URL(b1V18,import.meta.url),'utf8');
  assert.equal(hash(text),'3053b010b27d51c233347e74bec4a324c1ced3167247047a2a927cddfe1b1b5e');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256,hash(JSON.stringify(doc.frozen)));
  return doc.frozen as typeof frozen;
}
function pinnedB1V19() {
  const text = readFileSync(new URL(b1V19,import.meta.url),'utf8');
  assert.equal(hash(text),'189b0d6e962ccb47573c033a839773eccf63854edde2a877dc59a7a8e44abd9e');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256,hash(JSON.stringify(doc.frozen)));
  return doc.frozen as typeof frozen;
}
function pinnedB1V20() {
  const text = readFileSync(new URL(b1V20,import.meta.url),'utf8');
  assert.equal(hash(text),'3b945b5fd6351de5cb1e343587fc48143aa0b71b9c39eb2ef743ebc9df9b2d5a');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256,hash(JSON.stringify(doc.frozen)));
  return doc.frozen as typeof frozen;
}
function pinnedB1V21() {
  const text = readFileSync(new URL(b1V21,import.meta.url),'utf8');
  assert.equal(hash(text),'621595f6183a101c98d6585dc882f1b4a1ab513fca40f5cd1631612022f978e8');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256,hash(JSON.stringify(doc.frozen)));
  return doc.frozen as typeof frozen;
}
test('checked-in current manifest matches the evaluation inputs',()=>{
  assert.equal(manifestFile,'load/search-engines/manifest-b1-v24.json');
  assert.equal(loadManifest().sha256,document.sha256);
});
function pinnedB1V22() {
  const text = readFileSync(new URL('./manifest-b1-v22.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'd5e8dc37f8e0c955b26832002169b4701421a3b97e0a80fbe80e0e4885a71dd2');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen as typeof frozen;
}

function pinnedB1V23() {
  const text = readFileSync(new URL('./manifest-b1-v23.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '7f01226daed22bc52904fdac437e5e015138bab54906ccf9b837164181e3c317');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen as typeof frozen;
}

test('B1 v24 pins Channel descriptions with v23 conditions',()=>{
  const {version,date,sourceHashes,...conditions} = frozen;
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = pinnedB1V23();
  const migration = 'server/migrations/202612110005_channel_description.sql';
  assert.deepEqual([previousVersion,version],[23,24]);
  assert.equal(date,previousDate);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys(),migration].sort());
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','load/search-engines/manifest.ts','load/search-engines/summarize.ts',migration]);
});
test('B1 v23 pins Attachment download with v22 conditions',()=>{
  const {version,date,sourceHashes,...conditions} = pinnedB1V23();
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = pinnedB1V22();
  const migration = 'server/migrations/202612110004_attachment_download.sql';
  assert.deepEqual([previousVersion,version],[22,23]);
  assert.equal(date,previousDate);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys(),migration].sort());
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','load/search-engines/manifest.ts','load/search-engines/summarize.ts',migration]);
});
test('B1 v22 pins Attachment upload with v21 conditions',()=>{
  const {version,date,sourceHashes,...conditions} = pinnedB1V22();
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = pinnedB1V21();
  const migration = 'server/migrations/202612110003_attachment_upload.sql';
  assert.deepEqual([previousVersion,version],[21,22]);
  assert.equal(date,previousDate);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys(),migration].sort());
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','load/search-engines/manifest.ts','load/search-engines/summarize.ts',migration]);
});
test('B1 v21 pins both migrations with v20 schema and conditions',()=>{
  const {version,date,sourceHashes,...conditions} = pinnedB1V21();
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = pinnedB1V20();
  const migrations = ['server/migrations/202612110001_saved_messages.sql',
    'server/migrations/202612110002_attachment_storage.sql'];
  assert.deepEqual([previousVersion,version],[20,21]);
  assert.equal(date,previousDate);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys(),...migrations].sort());
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','deploy/db-grants.sql','load/search-engines/manifest.ts','load/search-engines/summarize.ts',
      ...migrations]);
});
test('B1 v20 refreshes source pins with v19 schema and conditions',()=>{
  const {version,date,sourceHashes,...conditions} = pinnedB1V20();
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = pinnedB1V19();
  assert.deepEqual([previousVersion,version],[19,20]);
  assert.deepEqual([previousDate,date],['2026-12-09','2026-12-11']);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys()]);
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','load/search-engines/manifest.ts','load/search-engines/summarize.ts']);
});
test('B1 v19 pins read-position grants with v18 schema and conditions',()=>{
  const {version,date,sourceHashes,...conditions} = pinnedB1V19();
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = pinnedB1V18();
  assert.deepEqual([previousVersion,version],[18,19]);
  assert.deepEqual([previousDate,date],['2026-12-08','2026-12-09']);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys()]);
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','deploy/db-grants.sql','load/search-engines/manifest.ts','load/search-engines/summarize.ts']);
});
test('B1 v18 records the Unread snapshot grants with v17 schema and conditions',()=>{
  const {version,sourceHashes,...conditions} = pinnedB1V18();
  const {version:previousVersion,sourceHashes:previousSources,...previousConditions} = pinnedB1V17();
  assert.deepEqual([previousVersion,version],[17,18]);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys()]);
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','deploy/db-grants.sql','load/search-engines/manifest.ts','load/search-engines/summarize.ts']);
});
test('B1 v17 records the Message Edit and Delete grants with v16 schema and conditions',()=>{
  const {version,date,sourceHashes,...conditions} = pinnedB1V17();
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = pinnedB1V16();
  assert.equal(version,previousVersion+1);
  assert.deepEqual([previousDate,date],['2026-12-05','2026-12-08']);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys()]);
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','deploy/db-grants.sql','load/search-engines/manifest.ts','load/search-engines/summarize.ts']);
});
test('B1 v16 records the Reaction grants with v15 schema and conditions',()=>{
  const {version,date,sourceHashes,...conditions} = pinnedB1V16();
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = pinnedB1V15();
  assert.equal(version,previousVersion+1);
  assert.deepEqual([previousDate,date],['2026-12-01','2026-12-05']);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys()]);
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','deploy/db-grants.sql','load/search-engines/manifest.ts','load/search-engines/summarize.ts']);
});
test('B1 v15 records the receipt discovery grants with v14 schema and conditions',()=>{
  const {version,date,sourceHashes,...conditions} = pinnedB1V15();
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = pinnedB1V14();
  assert.equal(version,previousVersion+1);
  assert.deepEqual([previousDate,date],['2026-11-27','2026-12-01']);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map(previousSources.map(source=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys()]);
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','deploy/db-grants.sql','load/search-engines/manifest.ts','load/search-engines/summarize.ts']);
});
test('B1 v14 records the deploy grants with v13 conditions',()=>{
  const text = readFileSync(new URL('./manifest-v13.json',import.meta.url),'utf8');
  assert.equal(hash(text),'8f251bfd2c646cbf73fc8028de145af4505ad3f5711cc1b585f60bab284f82fc');
  const v13 = JSON.parse(text);
  assert.equal(v13.sha256,'cc8c5649ad629649a24ed016524cafeac79b9de3238bef15a614714e53fe0b82');
  assert.equal(hash(JSON.stringify(v13.frozen)),v13.sha256);
  const {version,date,sourceHashes,...conditions} = pinnedB1V14();
  const {version:previousVersion,date:previousDate,sourceHashes:previousSources,...previousConditions} = v13.frozen;
  assert.equal(version,previousVersion+1);
  assert.deepEqual([previousDate,date],['2026-11-20','2026-11-27']);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map<string,string>(previousSources.map((source: {path:string;sha256:string})=>[source.path,source.sha256]));
  assert.deepEqual(sourceHashes.map(source=>source.path),[...before.keys()]);
  assert.deepEqual(sourceHashes.filter(source=>before.get(source.path)!==source.sha256).map(source=>source.path),
    ['.gitattributes','deploy/db-grants.sql','load/search-engines/manifest.ts','load/search-engines/summarize.ts']);
});
test('v13 pins the quality migration set to v12 and preserves the B1 baseline',()=>{
  const v12 = recorded(12), v13 = recorded(13);
  assert.equal(hash(JSON.stringify(v12.frozen)),v12.sha256);
  const {version,sourceHashes,b1,...conditions} = v13.frozen;
  const {version:previousVersion,sourceHashes:previousSources,b1:previousB1,...previousConditions} = v12.frozen;
  assert.equal(version,previousVersion+1);
  assert.deepEqual(conditions,previousConditions);
  assert.deepEqual(b1,{...previousB1,evidenceChecks:{...previousB1.evidenceChecks,
    publication:'B1 artifacts must match a checked-in B1 manifest'}});
  const before = new Map<string,string>(previousSources.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  const after = new Map<string,string>(sourceHashes.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  assert.deepEqual([...after.keys()],[...before.keys()]);
  assert.deepEqual([...after.keys()].filter(path=>before.get(path)!==after.get(path)),
    ['.gitattributes','load/search-engines/manifest.ts','load/search-engines/quality/run.ts','load/search-engines/summarize.ts']);
  assert.deepEqual(qualityMigrations(),[...before.keys()].filter(path=>path.startsWith('server/migrations/')));
});
test('v12 records only the section placement lookup migration and its manifest bookkeeping',()=>{
  const v11 = recorded(11), v12 = recorded(12);
  assert.equal(hash(JSON.stringify(v11.frozen)),v11.sha256);
  const {version,sourceHashes,...conditions} = v12.frozen;
  const {version:previousVersion,sourceHashes:previousSources,...previousConditions} = v11.frozen;
  assert.equal(version,previousVersion+1);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map<string,string>(previousSources.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  const after = new Map<string,string>(sourceHashes.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  assert.deepEqual([...after.keys()].filter(path=>before.get(path)!==after.get(path)),
    ['.gitattributes','load/search-engines/manifest.ts','server/migrations/202611200654_section_placement_channel_lookup.sql']);
  assert.ok([...before.keys()].every(path=>after.has(path)));
});
test('v11 records only the NULL-safe B1 policy and its manifest bookkeeping',()=>{
  const v9 = recorded(9), v11 = recorded(11);
  assert.equal(hash(JSON.stringify(v9.frozen)),v9.sha256);
  const {version,sourceHashes,b1,...conditions} = v11.frozen;
  const {version:previousVersion,sourceHashes:previousSources,b1:previousB1,...previousConditions} = v9.frozen;
  assert.deepEqual([previousVersion,version],[9,11]); // v10 is reserved on main.
  assert.deepEqual(conditions,previousConditions);
  assert.deepEqual(b1,{...previousB1,evidenceChecks:{...previousB1.evidenceChecks,
    publication:'B1 artifacts must match the checked-in v11 manifest'}});
  const before = new Map<string,string>(previousSources.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  const after = new Map<string,string>(sourceHashes.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  assert.deepEqual([...after.keys()],[...before.keys()]);
  assert.deepEqual([...after.keys()].filter(path=>before.get(path)!==after.get(path)),
    ['.gitattributes','load/search-engines/b1.sql','load/search-engines/manifest.ts','load/search-engines/summarize.ts']);
});
test('v8 records only the NULL-Topic receipt trigger migration and its manifest bookkeeping',()=>{
  const v7 = recorded(7), v8 = recorded(8);
  assert.equal(hash(JSON.stringify(v7.frozen)),v7.sha256);
  const {version,sourceHashes,...conditions} = v8.frozen;
  const {version:previousVersion,sourceHashes:previousSources,...previousConditions} = v7.frozen;
  assert.equal(version,previousVersion+1);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map<string,string>(previousSources.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  const after = new Map<string,string>(sourceHashes.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  assert.deepEqual([...after.keys()].filter(path=>before.get(path)!==after.get(path)),
    ['.gitattributes','load/search-engines/manifest.ts','server/migrations/202611200621_send_receipt_null_topic.sql']);
  assert.ok([...before.keys()].every(path=>after.has(path)));
});
test('v7 records only the Invite cleanup migration and its manifest bookkeeping',()=>{
  const v6 = recorded(6), v7 = recorded(7);
  assert.equal(hash(JSON.stringify(v6.frozen)),v6.sha256);
  const {version,sourceHashes,...conditions} = v7.frozen;
  const {version:previousVersion,sourceHashes:previousSources,...previousConditions} = v6.frozen;
  assert.equal(version,previousVersion+1);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map<string,string>(previousSources.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  const after = new Map<string,string>(sourceHashes.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  assert.deepEqual([...after.keys()].filter(path=>before.get(path)!==after.get(path)),
    ['.gitattributes','load/search-engines/manifest.ts','server/migrations/202611200223_invite_cleanup.sql']);
  assert.ok([...before.keys()].every(path=>after.has(path)));
});
test('v6 records only the Channel archive migration and its manifest bookkeeping',()=>{
  const v5 = recorded(5), v6 = recorded(6);
  assert.equal(hash(JSON.stringify(v5.frozen)),v5.sha256);
  const {version,sourceHashes,...conditions} = v6.frozen;
  const {version:previousVersion,sourceHashes:previousSources,...previousConditions} = v5.frozen;
  assert.equal(version,previousVersion+1);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map<string,string>(previousSources.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  const after = new Map<string,string>(sourceHashes.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  assert.deepEqual([...after.keys()].filter(path=>before.get(path)!==after.get(path)),
    ['.gitattributes','load/search-engines/manifest.ts','server/migrations/202611200410_channel_archive.sql']);
  assert.ok([...before.keys()].every(path=>after.has(path)));
});
test('v5 records only the sections migration and its manifest bookkeeping',()=>{
  const v4 = recorded(4), v5 = recorded(5);
  assert.equal(hash(JSON.stringify(v4.frozen)),v4.sha256);
  const {version,sourceHashes,...conditions} = v5.frozen;
  const {version:previousVersion,sourceHashes:previousSources,...previousConditions} = v4.frozen;
  assert.equal(version,previousVersion+1);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map<string,string>(previousSources.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  const after = new Map<string,string>(sourceHashes.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  assert.deepEqual([...after.keys()].filter(path=>before.get(path)!==after.get(path)),
    ['.gitattributes','load/search-engines/manifest.ts','server/migrations/202611200204_member_sections.sql']);
  assert.ok([...before.keys()].every(path=>after.has(path)));
});
test('v4 records only the Move migration and its manifest bookkeeping',()=>{
  const v3 = recorded(3), v4 = recorded(4);
  assert.equal(v3.sha256,'7bd43fdc66d13276a0003d896aaa08ed9d98f9d672aa205c7dfdd2fca60493f6');
  assert.equal(hash(JSON.stringify(v3.frozen)),v3.sha256);
  const {version,sourceHashes,...conditions} = v4.frozen;
  const {version:previousVersion,sourceHashes:previousSources,...previousConditions} = v3.frozen;
  assert.equal(version,previousVersion+1);
  assert.deepEqual(conditions,previousConditions);
  const before = new Map<string,string>(previousSources.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  const after = new Map<string,string>(sourceHashes.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  assert.deepEqual([...after.keys()].filter(path=>before.get(path)!==after.get(path)),
    ['.gitattributes','load/search-engines/manifest.ts','server/migrations/202611200141_move_to_topic.sql']);
  assert.ok([...before.keys()].every(path=>after.has(path)));
});
test('manifest v2 stays as recorded for the #153 1M run',()=>{
  const v2 = recorded(2);
  assert.equal(v2.sha256,'9b649cf9773b4926d28e2ef30d57fe74175d449c5d85bf9b560ee4694234e272');
  assert.equal(hash(JSON.stringify(v2.frozen)),v2.sha256);
});
test('v3 changes only the version and sourceHashes; every condition equals v2',()=>{
  const strip = ({version,sourceHashes,...rest}: Record<string,unknown>) => rest;
  // Recorded v3, not the live snapshot: the guarantee must not depend on the local Node version.
  const v2 = recorded(2).frozen, v3 = recorded(3).frozen;
  assert.deepEqual(strip(v3),strip(v2));
  assert.equal(v3.version,3);
  const before = new Map(v2.sourceHashes.map((s: {path:string;sha256:string})=>[s.path,s.sha256]));
  const changed = v3.sourceHashes.filter((s: {path:string;sha256:string})=>before.get(s.path)!==s.sha256).map((s: {path:string})=>s.path);
  // Reviewed: the slice-4 migration, its column grants, its LF attribute line and the version pointer itself.
  assert.deepEqual(changed,['.gitattributes','deploy/db-grants.sql','load/search-engines/manifest.ts','server/migrations/202611190515_history_generation.sql']);
  assert.ok(v2.sourceHashes.every((s: {path:string})=>v3.sourceHashes.some((t: {path:string})=>t.path===s.path)));
});
test('manifest v1 stays as recorded for the 2026-11-17 results',()=>{
  const v1 = recorded(1);
  assert.equal(v1.sha256,'b4e3f0835d7e315f65f96c79086b4d5c9fb2ca9c651d9e3fd694c0fde11cd356');
  assert.equal(hash(JSON.stringify(v1.frozen)),v1.sha256);
});
test('v2 changes only the query path and sources; performance conditions equal v1',()=>{
  const v2 = recorded(2).frozen;
  const strip = ({version,date,sourceHashes,queryPath,...rest}: Record<string,unknown>) => rest;
  assert.deepEqual(strip(v2),strip(recorded(1).frozen));
  assert.deepEqual([v2.version,v2.date],[2,'2026-11-17']);
  assert.ok(v2.sourceHashes.some((s: {path:string})=>s.path==='load/search-engines/definer.sql'));
});
test('v9 pins the v2 data, query classes, migrations, conditions and PGroonga gates',()=>{
  const v2 = recorded(2);
  const v9 = recorded(9).frozen;
  assert.equal(v9.b1.baselineSha256,v2.sha256);
  for (const field of ['generator','node','quality','performance','smoke','timing','image','settings','shmBytes'])
    assert.deepEqual(v9[field],v2.frozen[field],field);
  const {b1Settings,...sessionPolicy} = v9.sessionPolicy;
  assert.deepEqual(sessionPolicy,v2.frozen.sessionPolicy);
  assert.deepEqual(b1Settings,{...v2.frozen.sessionPolicy.appSettings,search_path:'pg_catalog, pg_temp'});
  const migrations = v2.frozen.sourceHashes.filter((s: {path:string})=>s.path.startsWith('server/migrations/'));
  assert.deepEqual(v9.b1.migrations,migrations.map((s: {path:string})=>s.path));
  const unchanged = new Set([...v9.b1.migrations,...['schema.sql','seed.ts','queries.ts','pgroonga.sql'].map(f=>'load/search-engines/'+f)]);
  const sources = (sources: {path:string;sha256:string}[]) => sources.filter(s=>unchanged.has(s.path));
  assert.deepEqual(sources(v9.sourceHashes),sources(v2.frozen.sourceHashes));
  assert.equal(v9.b1.engine,'pgroonga');
  assert.equal(v9.b1.criteria.p95LimitMs,500);
  assert.equal(v9.b1.criteria.samplesPerQueryRound,100);
  assert.equal(v9.b1.criteria.minimumLength,2);
  assert.equal(v9.queryPath.pageSize,20);
});
test('LF attributes cover exactly the frozen inputs and manifests',()=>{
  const attributes = readFileSync(new URL('../../.gitattributes',import.meta.url),'utf8')
    .split('\n').filter(line=>line && !line.startsWith('#'));
  assert.deepEqual(attributes,[...frozen.sourceHashes.map(source=>source.path),
    'load/search-engines/manifest-v1.json','load/search-engines/manifest-v2.json','load/search-engines/manifest-v3.json','load/search-engines/manifest-v4.json','load/search-engines/manifest-v5.json','load/search-engines/manifest-v6.json','load/search-engines/manifest-v7.json','load/search-engines/manifest-v8.json','load/search-engines/manifest-v9.json','load/search-engines/manifest-v11.json','load/search-engines/manifest-v12.json','load/search-engines/manifest-v13.json',`load/search-engines/${b1V14}`,`load/search-engines/${b1V15}`,`load/search-engines/${b1V16}`,`load/search-engines/${b1V17}`,`load/search-engines/${b1V18}`,`load/search-engines/${b1V19}`,`load/search-engines/${b1V20}`,`load/search-engines/${b1V21}`,'load/search-engines/manifest-b1-v22.json','load/search-engines/manifest-b1-v23.json',manifestFile]
    .sort().map(path=>`/${path} text eol=lf`));
});
test('manifest content tampering is refused',()=>{
  assert.throws(()=>verifyManifest({...document,sha256:'changed'}),/content hash mismatch/);
});
for (const field of ['generator','sourceHashes','quality','performance','timing','image','sessionPolicy','settings','shmBytes','smoke','queryPath','b1'] as const) {
  test(`changed ${field} is refused before a run`,()=>{
    const actual = structuredClone(frozen);
    Object.assign(actual,{[field]:'changed'});
    assert.throws(()=>verifyManifest(document,actual),/manifest mismatch/);
  });
}
for (const [name,value] of [['SEARCH_ROWS','1000'],['SEARCH_TRANSACTIONS','1']]) {
  test(`${name} override is refused`,t=>{
    const before = process.env[name]; process.env[name]=value;
    t.after(()=>{if (before===undefined) delete process.env[name]; else process.env[name]=before;});
    assert.throws(()=>verifyManifest(document),/differs from frozen/);
  });
}
for (const mismatch of ['none','postgres','extensions','settings','packages']) {
  test(`runtime ${mismatch} verification`,()=>{
    const sql = (text: string)=>text.includes('server_version_num') ? (mismatch==='postgres'?'180005':'180006') :
      JSON.stringify(text.includes('pg_available_extensions') ? (mismatch==='extensions'?{}:extensions) : (mismatch==='settings'?{}:settings));
    const docker = ()=>mismatch==='packages'?'changed|version':Object.entries(packages).map(p=>p.join('|')).join('\n');
    if (mismatch==='none') verifyRuntime(sql,docker,'disposable');
    else assert.throws(()=>verifyRuntime(sql,docker,'disposable'),/Frozen/);
  });
}
test('a hung client is killed with a bounded, redacted error',()=>{
  const start = Date.now();
  assert.throws(()=>boundedCommand(process.execPath,['-e','setInterval(()=>{},1000)'],50),/timed out \(50 ms limit\)/);
  assert.ok(Date.now()-start<3000);
});
test('client exceptions omit stdout, stderr and input',()=>{
  assert.throws(()=>boundedCommand(process.execPath,['-e',"console.error('private-value');process.exit(1)"],1000,'private-input'),error=>{
    assert.doesNotMatch(String(error),/private-value|private-input/);return true;
  });
});

test('an unavailable command fails without leaking the input',()=>{
  assert.throws(()=>boundedCommand('/nonexistent-search-test-command',[],50,'private-input'),/failed/);
});

for (const reused of [false,true]) {
  test(`different image identity with matching runtime passes and is recorded (reused=${reused})`,()=>{
    const id = 'sha256:'+'b'.repeat(64);
    const record = resolveImage(()=>id,'mutable-tag',reused);
    assert.notEqual(record.id,frozen.image.historicalId);
    assert.deepEqual(JSON.parse(JSON.stringify(record)),{id,reused});
    const sql = (text:string)=>text.includes('server_version_num') ? '180006' :
      JSON.stringify(text.includes('pg_available_extensions') ? extensions : settings);
    const docker = ()=>Object.entries(packages).map(p=>p.join('|')).join('\n');
    verifyRuntime(sql,docker,'disposable');
    assert.throws(()=>verifyRuntime(()=> '180005',docker,'disposable'),/PostgreSQL version mismatch/);
  });
}
test('both runners launch the recorded settings, compared in pg_settings units',()=>{
  // pg_settings: buffers/cache use 8kB, work memory kB, WAL MB, timeout seconds.
  const units: Record<string,number> = {shared_buffers:8192,effective_cache_size:8192,
    work_mem:1024,maintenance_work_mem:1024,max_wal_size:1024*1024,checkpoint_timeout:1};
  const scales: Record<string,number> = {MB:1024*1024,GB:1024**3,min:60};
  const launched = Object.fromEntries(postgresArguments.slice(1).filter((_,i)=>i%2===1).map(arg=>{
    const [name,value] = arg.split('=') as [string,string];
    const match = /^(\d+)(MB|GB|min)$/.exec(value);
    return [name,match ? String(Number(match[1])*scales[match[2]!]!/units[name]!) : value];
  }));
  assert.deepEqual({...launched,server_encoding:'UTF8'},frozen.settings);
  assert.deepEqual(Object.fromEntries(Object.keys(units).map(name=>[name,launched[name]])),{
    shared_buffers:'16384',effective_cache_size:'524288',work_mem:'4096',
    maintenance_work_mem:'65536',max_wal_size:'1024',checkpoint_timeout:'300',
  });
  for (const runner of ['run.ts','quality/run.ts']) {
    const source = readFileSync(new URL(runner,import.meta.url),'utf8');
    assert.match(source,/image,\s*\.\.\.postgresArguments\]/);
    const launch = source.slice(source.indexOf("command('docker',['run'"),source.indexOf('POSTGRES_PASSWORD:password}'));
    assert.doesNotMatch(launch,/'-c'/,'runner must not override common launch settings');
  }
});
for (const role of ['owner','app']) {
  test(`${role}: inherited PGOPTIONS disabling bitmap scans is refused`,()=>{
    const effective = [{name:'enable_bitmapscan',setting:'off',boot_val:'on',category:'Query Tuning / Planner Method Configuration'}];
    const sql = (text: string)=>{
      if (!text.includes('count(*)')) return JSON.stringify(sessionSettings);
      assert.match(text,/category LIKE 'Query Tuning%'/);
      assert.match(text,/setting IS DISTINCT FROM boot_val/);
      return String(effective.filter(s=>s.category.startsWith('Query Tuning') && s.setting!==s.boot_val).length);
    };
    assert.throws(()=>verifySession(sql),/planner defaults mismatch/);
  });
  test(`${role}: frozen planner and session defaults pass`,()=>{
    verifySession(text=>text.includes('count(*)') ? '0' : JSON.stringify(sessionSettings));
    assert.throws(()=>verifySession(()=>JSON.stringify({...sessionSettings,row_security:'off'})),/session settings mismatch/);
  });
}

test('runtime GUC verification loads PGroonga and reads typed values in the same backend',()=>{
  let initialized = false;
  verifyRuntime(text=>{
    if (text.includes('server_version_num')) return '180006';
    if (text.includes('pg_available_extensions')) return JSON.stringify(extensions);
    assert.match(text,/DO \$\$ BEGIN PERFORM pgroonga_command\('status'\); END \$\$; SELECT json_object_agg/);
    initialized = true;
    return JSON.stringify(settings);
  },()=>Object.entries(packages).map(p=>p.join('|')).join('\n'),'test');
  assert.equal(initialized,true);
});
test('a planner override passes only when fixed in that role\'s session settings',()=>{
  // Shape of the pending #196 role default (jit=off): listing it in the frozen
  // app settings both requires the value and excludes it from the override count.
  const fixed = {...appSessionSettings,jit:'off'};
  const sql = (text: string)=>text.includes('count(*)') ? (text.includes("'jit'") ? '0' : '1')
    : JSON.stringify(text.includes("'jit'") ? fixed : appSessionSettings);
  verifySession(sql,'app',fixed);
  assert.throws(()=>verifySession(sql,'app'),/planner defaults mismatch/);
});
test('app sessions require 10s statement_timeout; owner setup keeps no SQL timeout',()=>{
  assert.equal(appSessionSettings.statement_timeout,'10000');
  assert.equal(sessionSettings.statement_timeout,'0');
  verifySession(text=>text.includes('count(*)')?'0':JSON.stringify(appSessionSettings),'app');
  assert.throws(()=>verifySession(text=>text.includes('count(*)')?'0':JSON.stringify(sessionSettings),'app'),/session settings mismatch/);
});
test('smoke mode is explicit, fixed, and cannot authorize formal overrides',t=>{
  const before = process.env.SEARCH_SMOKE;
  t.after(()=>{if(before===undefined) delete process.env.SEARCH_SMOKE; else process.env.SEARCH_SMOKE=before;});
  process.env.SEARCH_SMOKE='1';
  assert.equal(runKind(),'smoke');
  assert.equal(snapshot().performance.rows,1_000_000);
  assert.equal(snapshot().smoke.performance.rows,1000);
  process.env.SEARCH_SMOKE='0';
  assert.throws(()=>runKind(),/SEARCH_SMOKE must be/);
});

test('app runtime verifies hidden server preload settings via owner and still rejects drift',()=>{
  const visible = {...settings};
  delete visible.shared_preload_libraries;
  const sql = (text:string)=>text.includes('server_version_num')?'180006':
    JSON.stringify(text.includes('pg_available_extensions')?extensions:visible);
  const docker = ()=>Object.entries(packages).map(p=>p.join('|')).join('\n');
  verifyRuntime(sql,docker,'test',()=>settings.shared_preload_libraries!);
  assert.throws(()=>verifyRuntime(sql,docker,'test',()=>''),/preloaded libraries mismatch/);
  assert.throws(()=>verifyRuntime(sql,docker,'test'),/settings mismatch/);
  visible['pgroonga.enable_wal_resource_manager']='off';
  assert.throws(()=>verifyRuntime(sql,docker,'test',()=>settings.shared_preload_libraries!),/settings mismatch/);
});

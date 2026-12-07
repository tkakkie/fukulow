import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generatorRoute, proxyBinding, ubuntuAppAddress, ubuntuHttpsPort } from './dms-formal-network.ts';
import { harnessCaddyfile } from './dms-formal-local.ts';

test('Ubuntu sends the generators to Caddy on the private bridge at the published HTTPS port', () => {
  const generator = generatorRoute('local', true, ubuntuAppAddress, 'run-edge');
  const caddy = proxyBinding('local', true, ubuntuAppAddress);
  const alias = caddy[caddy.indexOf('--network-alias')+1];
  assert.deepEqual(generator.args, ['--network','run-edge']);
  assert.deepEqual(generator.address, `${alias}:${ubuntuHttpsPort}`);
  assert.equal(caddy[caddy.indexOf('-p')+1], `127.0.0.1:${ubuntuHttpsPort}:${ubuntuHttpsPort}`);
  assert.equal(caddy[caddy.indexOf('-e')+1], `FUKULOW_DOMAIN=https://${ubuntuAppAddress}, https://${generator.address}`);
  const config = harnessCaddyfile(readFileSync(new URL('../deploy/Caddyfile',import.meta.url),'utf8'),true,ubuntuHttpsPort);
  assert.match(config,/\btls internal\b/);
  assert.ok(config.includes(`https://{host}:${ubuntuHttpsPort}{uri}`));
  assert.deepEqual(generatorRoute('local',false,'localhost','run-edge'), {address:'host.docker.internal',args:[]});
  assert.deepEqual(proxyBinding('local',false,'localhost'), ['-p','127.0.0.1:443:443','-e','FUKULOW_DOMAIN=localhost, host.docker.internal']);
  assert.deepEqual(generatorRoute('ssh',false,'example.test','run-edge'), {address:'example.test',args:[]});
});

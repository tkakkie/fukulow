import { localNames } from './dms-formal-local.ts';

export const ubuntuHttpsPort = 18443;
const ubuntuProxyAlias = 'caddy';
export const ubuntuGeneratorAddress = `${ubuntuProxyAlias}:${ubuntuHttpsPort}`;
export const ubuntuAppAddress = `localhost:${ubuntuHttpsPort}`;

export function proxyBinding(target: 'local'|'ssh'|undefined, ubuntu: boolean, appAddress: string) {
  if (ubuntu) return [
    '--network-alias', ubuntuProxyAlias,
    '-p', `127.0.0.1:${ubuntuHttpsPort}:${ubuntuHttpsPort}`,
    '-e', `FUKULOW_DOMAIN=https://${ubuntuAppAddress}, https://${ubuntuGeneratorAddress}`,
  ];
  return ['-p', target === 'local' ? '127.0.0.1:443:443' : '443:443',
    '-e', `FUKULOW_DOMAIN=${target === 'local' ? localNames.join(', ') : appAddress}`];
}

export function generatorRoute(target: 'local'|'ssh'|undefined, ubuntu: boolean, appAddress: string, network: string) {
  // The alias resolves to Caddy only inside the run network. Native Docker needs no host routing.
  if (ubuntu) return { address: ubuntuGeneratorAddress, args: ['--network', network] };
  return { address: target === 'local' ? localNames[1] : appAddress, args: [] };
}

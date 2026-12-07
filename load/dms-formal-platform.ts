import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { localIdentity } from './dms-formal-local.ts';

export const macRelative = 'MAC-RELATIVE';
export const ubuntuRelative = 'UBUNTU-RELATIVE';

export function localPlatform(platform: NodeJS.Platform = process.platform) {
  if (platform !== 'darwin' && platform !== 'linux') throw new Error(`Unsupported local DM formal platform: ${platform}`);
  return platform;
}

export function localRunParent(platform: ReturnType<typeof localPlatform>, output: string) {
  return platform === 'linux' ? dirname(output) : '/tmp';
}

export function ubuntuMachine(read: (path: string, encoding: 'utf8') => string = readFileSync) {
  const id = read('/etc/machine-id', 'utf8').trim();
  if (!/^[a-f0-9]{32}$/.test(id) || /^0+$/.test(id)) throw new Error('Ubuntu machine ID is unreadable or invalid');
  return createHash('sha256').update(id).digest('hex');
}

export function localHostIdentity(platform: ReturnType<typeof localPlatform>, machine?: string) {
  const identity = localIdentity(platform);
  if (platform === 'darwin') return identity;
  return { ...identity, machine: machine ?? ubuntuMachine() };
}

export function matchesUbuntuHost(host: unknown, machine: unknown) {
  if (typeof machine !== 'string' || !/^[a-f0-9]{64}$/.test(machine) || typeof host !== 'object' || host === null) return false;
  const identity = host as {machine?: unknown; kernel?: unknown};
  return identity.machine === machine && typeof identity.kernel === 'string' && /^linux\s/.test(identity.kernel);
}

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertPinned } from '../harness-core/host.ts';

export const k6Base = 'grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276';
const revLabel = 'org.opencontainers.image.revision';
export const timingLabel = 'io.fukulow.topic-send.timing-patch';
export const k6Label = 'io.fukulow.topic-send.k6-patch';
export type Pins = { commit: string; includes758: boolean; timed: string; plain: string; k6: string; patch: string; k6Patch: string };
type Run = (args: string[]) => string;
const hex = /^[a-f0-9]{64}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const digest = (...parts: Buffer[]) => createHash('sha256').update(Buffer.concat(parts)).digest('hex');

export function sourceDigests(root: string) {
  const path = (name: string) => readFileSync(resolve(root, 'load', name));
  return { patch: digest(path('topic-send/timing.patch')),
    k6Patch: digest(path('move/k6-exact-arrivals.patch'), path('topic-send/k6-control.patch'), path('topic-send/k6.Dockerfile')) };
}

export function verifyPins(pins: Pins, root: string, git: Run, docker: Run) {
  if (!pins || !/^[a-f0-9]{40}$/.test(pins.commit) || typeof pins.includes758 !== 'boolean' ||
    ![pins.timed, pins.plain, pins.k6].every(id => imageId.test(id)) ||
    new Set([pins.timed, pins.plain, pins.k6]).size !== 3 ||
    ![pins.patch, pins.k6Patch].every(hash => hex.test(hash))) throw new Error('Malformed Topic-send pin manifest');
  assertPinned(git, pins.commit);
  const actual = sourceDigests(root);
  if (actual.patch !== pins.patch || actual.k6Patch !== pins.k6Patch) throw new Error('Patch digest differs from pin');
  return Object.fromEntries((['timed', 'plain', 'k6'] as const).map(arm => {
    const [id, labels] = JSON.parse(docker(['image', 'inspect', '--format', '[{{json .Id}},{{json .Config.Labels}}]', pins[arm]]));
    if (id !== pins[arm] || labels?.[revLabel] !== pins.commit ||
      (labels?.[timingLabel] ?? '') !== (arm === 'timed' ? pins.patch : '') ||
      (labels?.[k6Label] ?? '') !== (arm === 'k6' ? pins.k6Patch : ''))
      throw new Error(`Image or build metadata differs from pin for ${arm}`);
    return [arm, { id, labels }];
  }));
}

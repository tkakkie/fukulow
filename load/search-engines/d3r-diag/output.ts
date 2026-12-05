import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { save } from '../bench.ts';
import { checkout } from './variants.ts';

export function outputDirectory(path: string) {
  assert.ok(isAbsolute(path), 'Use an absolute --out path outside the checkout');
  const parent = realpathSync(dirname(path));
  const target = join(parent, basename(path));
  const fromCheckout = relative(realpathSync(checkout), target);
  assert.ok(fromCheckout === '..' || fromCheckout.startsWith('../'), 'Output must be outside the checkout');
  mkdirSync(target, {mode: 0o700});
  return {
    save: (name: string, value: unknown) => save(join(target, name), value),
    text: (name: string, value: string) => writeFileSync(join(target, name), value),
    event: (event: unknown) => appendFileSync(join(target, 'events.ndjson'), JSON.stringify(event) + '\n'),
  };
}
export type Output = ReturnType<typeof outputDirectory>;

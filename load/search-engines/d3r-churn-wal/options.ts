import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { outsideCheckout } from '../../proxy-target.ts';
import { full } from '../d3r-churn/design.ts';

export function options(args: string[]) {
  const {values} = parseArgs({args, options: {
    out: {type: 'string'}, 'app-image': {type: 'string'}, 'from-backfill': {type: 'string'}, smoke: {type: 'boolean'},
  }});
  const smoke = values.smoke === true;
  assert.ok(values.out && values['app-image'], 'Use --out=<new external directory> and --app-image=sha256:<id>');
  assert.match(values['app-image'], /^sha256:[0-9a-f]{64}$/, 'Use an immutable app image ID');
  const from = values['from-backfill'];
  assert.ok(smoke ? from === undefined : from, smoke ? '--smoke uses a fresh fixture' : '--from-backfill is required outside smoke');
  return {smoke, from, out: outsideCheckout(values.out), appImage: values['app-image'],
    rows: smoke ? 1000 : full.rows, operations: smoke ? 50 : 2000};
}

export type Options = ReturnType<typeof options>;

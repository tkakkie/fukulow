import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sendConfig } from './send.ts';

test('W1 preallocates all 100 k6 VUs at the existing cap', () => {
  const {preAllocatedVUs, maxVUs, seconds, rates} = sendConfig(false);
  assert.deepEqual({preAllocatedVUs, maxVUs, seconds, rates},
    {preAllocatedVUs: 100, maxVUs: 100, seconds: 3600, rates: [50]});
  assert.equal(sendConfig(true).preAllocatedVUs, 20);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { refusalMetricName, refusalSecond, refusalSubmetric, refusalThresholds, refusalsBySecond, type RefusalLane } from './pool-before-after-refusal-metrics.ts';

test('46,320 refusals fill only 240 lane-second buckets and preserve every count', () => {
  const lastSecond = 82;
  const thresholds = refusalThresholds(lastSecond);
  const metrics: Record<string,{values:{count:number}}> = {};
  const increment = (name: string) => ((metrics[name] ??= {values:{count:0}}).values.count++);
  const byLane = {send:250,reads:500,signin:20,reader:2} satisfies Record<RefusalLane,number>;
  for (let second=0; second<60; second++) {
    for (const [lane,rate] of Object.entries(byLane) as [RefusalLane,number][]) {
      const name = refusalMetricName(lane);
      for (let n=0; n<rate; n++) {
        const elapsed = second*1000+n*1000/rate;
        const bucket = refusalSubmetric(lane,refusalSecond(elapsed,lastSecond));
        assert.deepEqual(thresholds[bucket],['count>=0']);
        increment(name);
        increment(bucket);
      }
    }
  }
  assert.equal(Object.keys(metrics).length,4+240);
  assert.deepEqual(refusalsBySecond(metrics,lastSecond),Array.from({length:60},(_,second) => ({second,byLane})));
});

test('refusal buckets include the drain and distinguish zero refusals from incomplete counts', () => {
  const lastSecond = 82;
  assert.equal(refusalSecond(999.9,lastSecond),0);
  assert.equal(refusalSecond(1000,lastSecond),1);
  assert.equal(refusalSecond(200_000,lastSecond),lastSecond+1);
  assert.deepEqual(refusalsBySecond({},lastSecond),[]);
  const metrics = {
    [refusalMetricName('reader')]:{values:{count:1}},
    [refusalSubmetric('reader',lastSecond)]:{values:{count:1}},
  };
  assert.deepEqual(refusalsBySecond(metrics,lastSecond),[{second:lastSecond,byLane:{reader:1}}]);
  metrics[refusalMetricName('reader')].values.count++;
  assert.equal(refusalsBySecond(metrics,lastSecond),undefined);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { batch, update } from './pool-before-after-fixed-fixture.ts';
import type { EvidenceRun } from './pool-before-after-evidence.ts';
import { fixedPass } from './pool-before-after-fixed-limits.ts';
import { verdict, verdictReport } from './pool-before-after-verdict.ts';
import type { Operation } from './pool-before-after-whole-request.ts';

function fixture() {
  const part1=batch('formal'), part2=batch('fixed-limits');
  const mixed=(arm:'A'|'B',pair=1)=>part1.runs.find(({run})=>run.scenario==='mixed' && run.arm===arm && run.pair===pair)!;
  const ubuntu=(pair=1)=>part2.runs.find(({run})=>run.scenario==='mixed' && run.pair===pair)!;
  function step() {
    const result=verdict(part1,part2);
    const m=result.steps.find(row=>row.scenario==='mixed' && row.rate===250);
    assert.ok(m,result.errors.join(', '));
    assert.deepEqual(result.mixed250,m);
    return m;
  }
  const saturate=(pair=1)=>update(mixed('B',pair),'send').lose(151,'rejected503');
  return {part1,part2,mixed,ubuntu,step,saturate};
}

test('B received at least 99% and the existing comparison governs',()=>{
  const f=fixture();
  update(f.mixed('B'),'send').lose(150,'otherErrors');
  update(f.mixed('A'),'send').lose(150,'rejected503');
  update(f.ubuntu(),'send').latency.p95=1000;
  const step=f.step();
  assert.equal(step.status,'PASS');
  assert.equal(step.reported,'PASS');
  assert.equal(step.fixed.length,0);
  assert.equal(step.comparison[0].comparison?.baselineSuccessRate,.99);
});

test('B received the load but REPORT ONLY requires three Part 2 passes',()=>{
  const f=fixture();
  f.saturate();
  assert.equal(f.step().reported,fixedPass);
  const result=verdict(f.part1,f.part2);
  assert.match(verdictReport(result),/\*\*#519 mixed 250\/s:\*\* PASS \(fixed limits\); comparison NOT EVALUATED/);
  assert.equal(f.step().comparison[0].comparison?.status,'REPORT ONLY');
  assert.deepEqual(f.step().fixed,[{run:1,status:'PASS'},{run:2,status:'PASS'},{run:3,status:'PASS'}]);
  update(f.ubuntu(3),'signin').lose(13,'otherErrors');
  assert.equal(f.step().status,'FAIL');
});

for (const sign of ['rejected503','rejected429','otherErrors','clientTimeouts','p95'] as const) {
  test(`B shortfall with ${sign} requires Part 2`,()=>{
    const f=fixture();
    const l=update(f.mixed('B'),'reads');
    l.drop();
    if (sign==='p95') {
      l.latency.p95=100.0001;
      l.latency.p99=200;
    } else l.lose(1,sign);
    assert.equal(f.step().reported,fixedPass);
    assert.equal(f.step().comparison[0].comparison?.status,'NOT EVALUATED');
    assert.equal(f.step().comparison[0].method,'fixed limits');
    const a=update(f.ubuntu(),'send').latency;
    a.p95=100.0001;a.p99=200;
    assert.equal(f.step().status,'FAIL');
  });
}

test('send limiter interference remains invalid evidence even with a shortfall',()=>{
  const f=fixture();
  const b=update(f.mixed('B'),'send');
  b.drop();
  b.lose(1,'rejected429');
  assert.equal(f.step().status,'NOT EVALUATED');
  assert.equal(f.step().fixed.length,0);
});

test('B shortfall without a server sign stays NOT EVALUATED even when Part 2 would pass',()=>{
  const f=fixture();
  const b=update(f.mixed('B'),'send');
  b.drop();b.lose(1,'transportErrors');
  b.latency.p95=100;b.latency.p99=250.001;
  update(f.mixed('B'),'reads').lose(1,'rejected503');
  assert.equal(f.step().status,'NOT EVALUATED');
  assert.equal(f.step().fixed.length,0);
});

test('each short B operation needs a server sign when several are short',()=>{
  const f=fixture();
  const b=update(f.mixed('B'),'reads');
  b.drop();b.lose(1,'rejected503');
  update(f.mixed('B'),'signin').drop();
  assert.equal(f.step().status,'NOT EVALUATED');
});

test('offer shortfall uses the existing inclusive delivery tolerance even without explicit drops',()=>{
  const f=fixture();
  const b=update(f.mixed('B'),'send');
  b.drop(750);
  b.metrics.dropped=b.lane.droppedIterations=0;
  assert.equal(f.step().status,'PASS');
  b.drop();
  b.metrics.dropped=b.lane.droppedIterations=0;
  assert.equal(f.step().status,'NOT EVALUATED');
  b.lose(1,'clientTimeouts');
  assert.equal(f.step().reported,fixedPass);

  const a=update(f.ubuntu(),'reads');
  a.drop(1500);
  a.metrics.dropped=a.lane.droppedIterations=0;
  assert.equal(f.step().reported,fixedPass);
  a.drop();
  a.metrics.dropped=a.lane.droppedIterations=0;
  assert.equal(f.step().status,'NOT EVALUATED');
});

test('mixed pairs require every comparison and Part 2; fixed limits never rescue a comparable FAIL',()=>{
  const f=fixture();
  f.saturate(1);
  assert.equal(f.step().reported,fixedPass);
  update(f.mixed('A',3),'send').lane.p99=22.01;
  assert.equal(f.step().status,'FAIL');
  assert.equal(f.step().comparison[2].comparison?.status,'FAIL');
  update(f.mixed('B',2),'reads').drop();
  assert.equal(f.step().status,'FAIL');
  assert.equal(f.step().comparison[1].status,'NOT EVALUATED');
});

test('legacy FAIL takes precedence when a comparable A recorded zero successes',()=>{
  const f=fixture();
  f.saturate();
  const l=update(f.mixed('A',2),'send');
  l.lose(l.lane.attempted,'rejected503');
  assert.equal(f.step().comparison[1].comparison?.status,'FAIL');
  assert.equal(f.step().status,'FAIL');
});

test('a NOT EVALUATED pair blocks a fixed-limits PASS from a different pair',()=>{
  const f=fixture();
  f.saturate(2);
  update(f.mixed('B'),'signin').drop();
  assert.equal(f.step().status,'NOT EVALUATED');
  assert.equal(f.step().fixed.length,3);
});

for (const [op,p95,p99,success] of [
  ['send',100,250,99],['reads',100,250,99],['signin',250,500,99],['reader',100,250,100],
] as const) {
  test(`${op} fixed success, p95 and p99 boundaries are inclusive`,()=>{
    const f=fixture();
    f.saturate();
    const a=update(f.ubuntu(2),op);
    a.lose(a.lane.attempted*(100-success)/100,'rejected503');
    a.latency.p95=p95;a.latency.p99=p99;
    assert.equal(f.step().reported,fixedPass);
    a.latency.p95=p95-0.001;a.latency.p99=p99-0.001;
    assert.equal(f.step().status,'PASS');
    a.lose(1,'otherErrors');
    assert.equal(f.step().fixed[1].reason,`${op} success`);
  });

  for (const [percentile,limit] of [['p95',p95],['p99',p99]] as const) test(`${op} fixed ${percentile} fails just above its limit`,()=>{
    const f=fixture();
    f.saturate();
    const {latency}=update(f.ubuntu(3),op);
    latency.p95=p95;latency.p99=p99;
    latency[percentile]=limit+0.00001;
    assert.equal(f.step().status,'FAIL');
    assert.equal(f.step().fixed[2].reason,`${op} ${percentile}`);
  });
}

test('A shortfall fails only when every affected operation shows a server sign',()=>{
  const f=fixture();
  f.saturate();
  const reads=update(f.ubuntu(2),'reads'), signins=update(f.ubuntu(2),'signin');
  reads.drop();
  signins.drop();
  reads.lose(1,'rejected503');
  signins.lose(1,'transportErrors');
  assert.equal(f.step().fixed[1].status,'NOT EVALUATED');
  assert.equal(f.step().status,'NOT EVALUATED');
  signins.latency.p95=250;signins.latency.p99=501;
  assert.equal(f.step().status,'NOT EVALUATED');
  signins.latency.p95=250.001;
  assert.equal(f.step().fixed[1].status,'FAIL');
  assert.equal(f.step().status,'FAIL');
});

for (const reason of ['otherErrors','clientTimeouts'] as const) test(`A shortfall with ${reason} alone fails`,()=>{
  const f=fixture();
  f.saturate();
  const a=update(f.ubuntu(),'send');
  a.drop();
  a.lose(1,reason);
  assert.equal(f.step().fixed[0].status,'FAIL');
});

test('actual reader drops affect their operation at the assigned rate only',()=>{
  const f=fixture();
  f.saturate();
  const reader=update(f.ubuntu(),'reader',1);
  reader.drop();
  reader.lose(1,'rejected503');
  assert.equal(f.step().reported,fixedPass);
  update(f.mixed('B'),'send',1).lose(301,'rejected503');
  const next=verdict(f.part1,f.part2).steps.find(s=>s.scenario==='mixed' && s.rate===500)!;
  assert.equal(next.fixed[0].reason,'A could not be given the load (reader: server sign)');
  assert.equal(next.status,'FAIL');
});

test('send-only fallback still measures the other Organization',()=>{
  const f=fixture();
  const b=f.part1.runs.find(({run})=>run.scenario==='send' && run.arm==='B')!;
  const a=f.part2.runs.find(({run})=>run.scenario==='send')!;
  update(b,'send').lose(151,'rejected503');
  update(a,'reader').lose(1,'clientTimeouts');
  const step=verdict(f.part1,f.part2).steps.find(s=>s.scenario==='send' && s.rate===250)!;
  assert.equal(step.status,'FAIL');
  assert.equal(step.fixed[0].reason,'reader success');
});

test('missing evidence in either Part 1 arm blocks fallback',()=>{
  for (const arm of ['B','A'] as const) {
    const f=fixture();
    f.saturate();
    f.mixed(arm).run.steps[0].evidence.samples=0;
    assert.equal(f.step().status,'NOT EVALUATED');
    assert.equal(f.step().fixed.length,0);
  }
});

test('B with full load and zero successes from timeouts routes to Part 2',()=>{
  const f=fixture();
  const b=update(f.mixed('B'),'reads');
  b.lose(b.lane.attempted,'clientTimeouts');
  const step=f.step();
  assert.equal(step.reported,fixedPass);
  assert.equal(step.comparison[0].comparison?.status,'REPORT ONLY');
  assert.equal(step.comparison[0].method,'fixed limits');
});

test('B drops arrivals and gets only 503s on started requests',()=>{
  const f=fixture();
  const b=update(f.mixed('B'),'send');
  b.drop();
  b.lose(b.lane.attempted,'rejected503');
  const step=f.step();
  assert.equal(step.reported,fixedPass);
  assert.equal(step.comparison[0].method,'fixed limits');
  assert.match(step.comparison[0].reason ?? '',/B shortfall with server signs/);
});

test('A with zero successes from 503s can use Part 2 when B is REPORT ONLY',()=>{
  const f=fixture();
  f.saturate();
  const a=update(f.mixed('A'),'send');
  a.lose(a.lane.attempted,'rejected503');
  assert.equal(f.step().reported,fixedPass);
  assert.equal(f.step().comparison[0].comparison?.status,'REPORT ONLY');
});

for (const name of ['send','reads','signin','reader'] as const) {
  test(`Part 1 A ${name} fails with full load and only transport errors`,()=>{
    const f=fixture();
    const a=update(f.mixed('A'),name);
    a.lose(a.lane.attempted,'transportErrors');
    const step=f.step();
    assert.equal(step.status,'FAIL');
    assert.equal(step.comparison[0].reason,name==='reader'?'other Organization':`success rate (${name})`);
    assert.equal(step.fixed.length,0);
  });

  test(`Part 1 B ${name} with full load and only transport errors ${name==='reader'?'stays a legacy FAIL':'routes to Part 2'}`,()=>{
    const f=fixture();
    const b=update(f.mixed('B'),name);
    b.lose(b.lane.attempted,'transportErrors');
    const step=f.step();
    if (name==='reader') {
      assert.equal(step.status,'FAIL');
      assert.equal(step.comparison[0].reason,'other Organization');
      return;
    }
    assert.equal(step.reported,fixedPass);
    assert.equal(step.comparison[0].comparison?.status,'REPORT ONLY');
    assert.equal(step.comparison[0].reason,`above B saturation (${name})`);
    assert.equal(step.fixed.length,3);
  });

  test(`Part 2 ${name} fails with full load and only transport errors`,()=>{
    const f=fixture();
    f.saturate();
    const a=update(f.ubuntu(),name);
    a.lose(a.lane.attempted,'transportErrors');
    const step=f.step();
    assert.deepEqual(step.fixed[0],{run:1,status:'FAIL',reason:`${name} success`});
    assert.equal(step.status,'FAIL');
  });

  for (const [phase,arm] of [['Part 1','A'],['Part 1','B'],['Part 2','A']] as const) {
    for (const problem of ['shortfall','no starts','missing counts','invalid latency'] as const) {
      test(`${phase} ${arm} ${name} with zero successes and ${problem} stays NOT EVALUATED`,()=>{
        const f=fixture();
        if (phase==='Part 2') f.saturate();
        const op=update(phase==='Part 2'?f.ubuntu():f.mixed(arm),name);
        if (problem==='shortfall') op.drop();
        if (problem==='no starts') op.drop(op.lane.attempted);
        op.lose(op.lane.attempted,'transportErrors');
        if (problem==='missing counts') op.metrics.started=null;
        if (problem==='invalid latency') op.latency.p95=0;

        const step=f.step();
        assert.equal(step.status,'NOT EVALUATED');
        if (phase==='Part 2') assert.equal(step.fixed[0].status,'NOT EVALUATED');
        else {
          assert.equal(step.comparison[0].status,'NOT EVALUATED');
          assert.equal(step.fixed.length,0);
        }
      });
    }
  }

  test(`Part 2 ${name} fails with full load and only 503s`,()=>{
    const f=fixture();
    f.saturate();
    const a=update(f.ubuntu(),name);
    a.lose(a.lane.attempted,'rejected503');
    const step=f.step();
    assert.equal(step.status,'FAIL');
    assert.equal(step.fixed[0].reason,`${name} success`);
  });

  test(`Part 2 ${name} fails with drops and only timeouts among started requests`,()=>{
    const f=fixture();
    f.saturate();
    const a=update(f.ubuntu(),name);
    a.drop();
    a.lose(a.lane.attempted,'clientTimeouts');
    const step=f.step();
    assert.equal(step.status,'FAIL');
    assert.equal(step.fixed[0].reason,`A could not be given the load (${name}: server sign)`);
  });
}

function failAllReaderRequests(run:EvidenceRun) {
  for (const index of run.run.steps.keys()) {
    const reader=update(run,'reader',index);
    reader.lose(reader.lane.attempted,'rejected503');
  }
  const reader=run.run.reader;
  reader.rejected503+=reader.accepted;
  reader.accepted=0;
  reader.p95=reader.p99=null;
}

test('Part 1 a full continuous reader outage obeys the comparison when B carries the load',()=>{
  const f=fixture();
  failAllReaderRequests(f.mixed('B'));
  assert.equal(f.step().status,'FAIL');
  assert.equal(f.step().comparison[0].reason,'other Organization');
  assert.equal(f.step().fixed.length,0);
  f.saturate();
  assert.equal(f.step().reported,fixedPass);
});

test('Part 2 a full continuous reader outage fails the reader success limit',()=>{
  const f=fixture();
  f.saturate();
  failAllReaderRequests(f.ubuntu());
  const step=f.step();
  assert.equal(step.status,'FAIL');
  assert.equal(step.fixed[0].reason,'reader success');
});

test('conflicting continuous and step reader outcomes block fallback',()=>{
  const f=fixture();
  f.saturate();
  const reader=f.mixed('A').run.reader;
  reader.rejected503=reader.attempted;
  reader.accepted=0;
  reader.p95=reader.p99=null;
  assert.equal(f.step().status,'NOT EVALUATED');
  assert.equal(f.step().fixed.length,0);
});

test('Part 2 refuses missing, malformed, unreconciled or zero-count operation evidence',()=>{
  for (const corrupt of [
    (m:ReturnType<typeof update>)=>{m.latency.count=0;},
    (m:ReturnType<typeof update>)=>{m.latency.count--;},
    (m:ReturnType<typeof update>)=>{m.latency.p95=NaN;},
    (m:ReturnType<typeof update>)=>{m.latency.p99=Infinity;},
    (m:ReturnType<typeof update>)=>{m.latency.p50=null;},
    (m:ReturnType<typeof update>)=>{m.latency.p50=11;},
    (m:ReturnType<typeof update>)=>{m.metrics.planned++;},
    (m:ReturnType<typeof update>)=>{m.metrics.started=null;},
    (m:ReturnType<typeof update>)=>{m.metrics.dropped++;},
    (m:ReturnType<typeof update>)=>{m.lane.clientTimeouts--;},
    (m:ReturnType<typeof update>)=>{m.lane.attempted++;},
  ]) {
    const f=fixture();
    f.saturate();
    corrupt(update(f.ubuntu(),'send'));
    assert.equal(f.step().status,'NOT EVALUATED',corrupt.toString());
  }
  for (const name of ['send','reads','signin','reader'] as Operation[]) {
    const f=fixture();
    f.saturate();
    delete f.ubuntu().metrics.steps[0].operations[name];
    assert.equal(f.step().status,'NOT EVALUATED');
  }
});

test('unattributed reader drops are broken evidence',()=>{
  const f=fixture();
  f.saturate();
  const reader=update(f.ubuntu(),'reader');
  reader.drop();
  reader.lose(1,'rejected503');
  reader.metrics.dropped=0;
  assert.equal(f.step().fixed[0].status,'NOT EVALUATED');
  assert.match(f.step().fixed[0].reason!,/attribution/);
});

function missReaderDuringDrains(run:EvidenceRun, missing:number, dropped:number) {
  run.metrics.readerDrainDrops=dropped;
  run.run.reader.droppedIterations=dropped;
  run.run.reader.attempted-=missing;
  run.run.reader.accepted-=missing;
  for (const row of run.run.steps) {
    row.reader.droppedIterations=dropped;
    row.evidence.complete=false;
  }
}

for (const arm of ['A','B'] as const) {
  for (const [label,missing,dropped,reason] of [
    ['a drain drop',1,1,'Other-Organization reader dropped arrivals during a drain'],
    ['silent drain stalls',88,0,'Incomplete continuous reader arrivals'],
  ] as const) {
    test(`Part 1 ${label} in ${arm} blocks fallback even when B shows server shortfall`,()=>{
      const f=fixture();
      const b=update(f.mixed('B'),'send');
      b.drop();
      b.lose(1,'rejected503');
      missReaderDuringDrains(f.mixed(arm),missing,dropped);
      const step=f.step();
      assert.equal(step.status,'NOT EVALUATED');
      assert.equal(step.comparison[0].status,'NOT EVALUATED');
      assert.equal(step.comparison[0].method,'comparison');
      assert.equal(step.comparison[0].reason,`${arm}: ${reason}`);
      assert.equal(step.fixed.length,0);
    });
  }
}

test('Part 1 an attributed reader drop is still incomplete continuous evidence for comparison',()=>{
  const f=fixture();
  update(f.mixed('A'),'reader').drop();
  const step=f.step();
  assert.equal(step.status,'NOT EVALUATED');
  assert.equal(step.comparison[0].method,'comparison');
  assert.deepEqual(step.comparison[0].comparison,{
    status:'NOT EVALUATED',reason:'missing continuous other-Organization evidence',
  });
  assert.equal(step.fixed.length,0);
});

test('B attributed reader window drops with a server sign route to Part 2',()=>{
  const f=fixture();
  const reader=update(f.mixed('B'),'reader');
  reader.drop();
  reader.lose(1,'rejected503');
  const step=f.step();
  assert.equal(step.reported,fixedPass);
  assert.equal(step.comparison[0].method,'fixed limits');
  assert.equal(step.comparison[0].reason,'B shortfall with server signs (reader)');
  assert.equal(step.comparison[0].comparison?.status,'NOT EVALUATED');
  assert.equal(step.fixed.length,3);
});

test('B attributed reader window drops require a server sign on the reader',()=>{
  const f=fixture();
  const b=f.mixed('B');
  const send=update(b,'send');
  send.drop();
  send.lose(1,'rejected503');
  update(b,'reader').drop();
  const step=f.step();
  assert.equal(step.status,'NOT EVALUATED');
  assert.equal(step.comparison[0].method,'comparison');
  assert.equal(step.comparison[0].reason,'B shortfall without a server sign for reader');
  assert.equal(step.fixed.length,0);
});

test('drain-only reader loss cannot be used as a server sign at a rate step',()=>{
  const f=fixture();
  f.saturate();
  missReaderDuringDrains(f.ubuntu(),1,1);
  assert.equal(f.step().status,'NOT EVALUATED');
  assert.match(f.step().fixed[0].reason!,/during a drain/);
  const a=update(f.ubuntu(),'send');
  a.drop();
  a.lose(1,'rejected503');
  assert.equal(f.step().status,'NOT EVALUATED');
});

test('Part 2 silent drain stalls block PASS even with no explicit reader drops',()=>{
  const f=fixture();
  f.saturate();
  missReaderDuringDrains(f.ubuntu(),88,0);
  assert.equal(f.step().status,'NOT EVALUATED');
  assert.equal(f.step().fixed[0].status,'NOT EVALUATED');
  assert.match(f.step().fixed[0].reason ?? '',/continuous reader/);
});

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startArm, type ArmOptions } from '../1579-channel-list/arm.ts';
import { type Measure } from '../1579-channel-list/host.ts';
import { measureHttp } from '../1579-channel-list/http-lane.ts';
import { is2xx } from '../1579-channel-list/http-samples.ts';
import { files } from '../1579-channel-list/report.ts';
import { captureErrorDetail } from '../519-unread-counts/counts-explain-error.ts';
import { checkLayout, type LayoutEvidence } from './body.ts';
import { capture } from './capture.ts';
import { checkEmptyMutes, fillMutes, layoutRelations, seedSections, type Variant } from './fixture.ts';
import { sampleSections, summarizeSections, type ReaderInput } from './http-samples.ts';
import { probe } from './options.ts';
import { sqlLane } from './sql-lane.ts';

export type Measurement = {
  sql: Awaited<ReturnType<typeof sqlLane>>;
  http: Awaited<ReturnType<typeof measureHttp<ReaderInput, LayoutEvidence>>>;
  capture?: { sample: Awaited<ReturnType<typeof capture>>['sample']; evidence: ReturnType<typeof checkLayout> | null };
};
type ArmResult = {
  kind: ArmOptions['kind']; sha: string; revision: string; imageId: string; loadSha256: string;
  fixture: Awaited<ReturnType<typeof seedSections>>['evidence'];
  measurements: Partial<Record<Variant, Measurement>>;
};

export async function measureArm(o: ArmOptions): Promise<ArmResult> {
  let stage = 'stack launch';
  try {
    const { stack, startApp, placement } = await startArm(o, probe);
    stage = 'D-100 r1 seed';
    const { data, members, evidence: fixture } = await seedSections(stack, o.kind);
    const arm: ArmResult = { kind: o.kind, sha: o.source.sha, revision: o.image.revision, imageId: o.image.id,
      loadSha256: o.source.loadSha256, fixture, measurements: {} };
    files(o.dir).json('fixture.json', fixture);
    const url = () => 'http://' + stack.dc('port', 'app', '8080') + '/api/v1/orgs/' + data.organization + '/me/sections';
    const candidate = o.kind === 'candidate';
    if (candidate) checkEmptyMutes(stack);
    const initial = candidate ? 'W0' : 'base';
    stage = initial + ' capture';
    o.guard(stack.env.LOAD_PROJECT);
    const captured = await capture(stack, { url: url(), token: data.reader }, { ...fixture, candidate }, files(o.dir), o.signal, startApp);
    const captureEvidence = { sample: captured.sample, evidence: captured.body && is2xx(captured.sample[0])
      ? checkLayout(captured.body, fixture.channels, initial) : null };
    const variants: Variant[] = candidate ? ['W0', 'W1'] : ['base'];
    for (const variant of variants) {
      const dir = join(o.dir, variant), scratch = join(o.scratch, variant);
      mkdirSync(dir, { mode: 0o700 });
      mkdirSync(scratch, { mode: 0o700 });
      const artifacts = files(dir), measure = o.measure(dir);
      const measured: Measure = async (label, work) => {
        o.guard(stack.env.LOAD_PROJECT);
        const result = await measure(label, work);
        o.guard(stack.env.LOAD_PROJECT);
        return result;
      };
      if (variant === 'W1') {
        stage = 'W1 fill';
        stack.dc('stop', 'app');
        fillMutes(stack, fixture);
      }
      stage = variant + ' SQL lane';
      const sql = await sqlLane(stack, captured.query, o.pgImage, scratch, fixture.channels, layoutRelations(o.kind), o.workload,
        artifacts, o.scope, o.signal, measured, placement?.verify);
      artifacts.json('sql.json', sql);
      stage = variant + ' HTTP lane';
      startApp();
      const http = await measureHttp(stack, o.source.source, scratch, { url: url(), channels: fixture.channels, variant }, members,
        o.workload, o.nodeId, artifacts, o.signal, measured, placement?.verify, '1580-sections/http-samples.ts', sampleSections,
        (raw, window) => summarizeSections(raw, window, variant));
      artifacts.json('http.json', http);
      arm.measurements[variant] = { sql, http, ...(variant === initial && { capture: captureEvidence }) };
    }
    return arm;
  } catch (error) {
    throw new Error(stage + ' · ' + captureErrorDetail(error), { cause: error });
  }
}

export type Arm = Awaited<ReturnType<typeof measureArm>>;

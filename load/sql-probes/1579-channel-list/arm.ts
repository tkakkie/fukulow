import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { movePlacement } from '../../move/placement.ts';
import { plan } from '../../move/plan.ts';
import { docker, startStack, type ComposeContext } from '../../slice5/stack.ts';
import { captureErrorDetail } from '../519-unread-counts/counts-explain-error.ts';
import { capture, logOptions } from './capture.ts';
import { checkDescriptions, fillDescriptions, seedList } from './fixture.ts';
import { httpLane } from './http-lane.ts';
import type { Arm } from './judge.ts';
import type { Measure } from './host.ts';
import type { Reader } from './http-samples.ts';
import { launchEvidence } from './launch-evidence.ts';
import type { Workload } from './options.ts';
import { files } from './report.ts';
import { sqlLane } from './sql-lane.ts';
import type { prepareSources } from './sources.ts';

type ArmSource = ReturnType<typeof prepareSources>['arms']['base'];
export type ArmOptions = {
  kind: Arm['kind']; source: ArmSource; image: { id: string; revision: string }; pgImage: string; pgId: string;
  nodeId?: string; dir: string; scratch: string; project: string; scope: string; smoke: boolean; workload: Workload;
  signal: AbortSignal; guard: (project?: string) => void; measure: (dir: string) => Measure;
};

export async function startArm(o: ArmOptions, probe = '1579') {
  let launchDetail: string | undefined, composeContext: ComposeContext | undefined;
  try {
    const placement = o.smoke ? undefined : movePlacement('linux', join(o.dir, 'placement.json'));
    const { burst, refill } = plan(o.smoke);
    const stack = await startStack({ id: 'db', project: o.project, source: o.source.source, image: o.source.tag,
      privateDir: o.scratch, burst, refill, labels: { ['io.fukulow.' + probe]: o.project }, port: '0',
      ubuntu: placement, dbOptions: logOptions,
      onLaunchFailure(error, context) { launchDetail = launchEvidence(o.dir, error, context); } });
    composeContext = stack;
    const image = (container: string) => docker('inspect', '--format', '{{.Image}}', container);
    const verifyImages = (app: string) => {
      if (image(app) !== o.image.id || image(stack.dc('ps', '--all', '-q', 'migrate')) !== o.image.id || image(stack.db) !== o.pgId)
        throw new Error('Running image differs from preflight image pin');
      placement?.verify(app, 'server');
    };
    verifyImages(stack.app);
    const startApp = () => {
      stack.dc('up', '-d', '--wait', '--wait-timeout', '90', '--no-build', '--no-deps', '--pull', 'never', 'app');
      verifyImages(stack.dc('ps', '-q', 'app'));
    };
    return { stack, startApp, placement };
  } catch (error) {
    throw new Error('stack launch · ' + (launchDetail ?? launchEvidence(o.dir, error, composeContext)), { cause: error });
  }
}

export async function measureArm(o: ArmOptions): Promise<Arm> {
  const { stack, startApp, placement } = await startArm(o);
  let stage = 'D fixture seed';
  try {
    const { data, members, evidence } = await seedList(stack, o.smoke, o.workload);
    const result: Arm = { kind: o.kind, sha: o.source.sha, revision: o.image.revision, imageId: o.image.id,
      loadSha256: o.source.loadSha256, fixture: evidence, measurements: {} };
    files(o.dir).json('fixture.json', evidence);
    const listUrl = () => 'http://' + stack.dc('port', 'app', '8080') + '/api/v1/orgs/' + data.organization + '/channels';
    if (o.kind === 'candidate') checkDescriptions(stack, false);
    const variants = o.kind === 'candidate' ? ['W0', 'W1'] as const : ['base'] as const;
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
        fillDescriptions(stack);
        startApp();
      }
      stage = variant + ' capture';
      o.guard(stack.env.LOAD_PROJECT);
      const reader: Reader = { url: listUrl(), token: data.reader, fixture: data, variant };
      console.log(variant + ' app SQL capture');
      const captured = await capture(stack, reader, evidence, artifacts, o.signal, startApp);
      stage = variant + ' SQL lane';
      const sql = await sqlLane(stack, captured.query, o.pgImage, scratch, evidence.channels, o.workload,
        artifacts, o.scope, o.signal, measured, placement?.verify);
      artifacts.json('sql.json', sql);
      stage = variant + ' HTTP lane';
      startApp();
      const http = await httpLane(stack, o.source.source, scratch, { url: listUrl(), fixture: data, variant }, members, o.workload,
        o.nodeId, artifacts, o.signal, measured, placement?.verify);
      artifacts.json('http.json', http);
      result.measurements[variant] = { sql, http, capture: { sample: captured.sample, evidence: captured.evidence }, roleChecked: true };
    }
    return result;
  } catch (error) {
    throw new Error(stage + ' · ' + captureErrorDetail(error), { cause: error });
  }
}

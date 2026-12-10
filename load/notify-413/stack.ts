import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cpuList } from '../harness-core/cpusets.ts';
import { verifyContainer } from '../slice5/ubuntu-placement.ts';
import { placementGateCommand, placementGateFile, placementGateMount } from '../slice5/placement-gate.ts';
import { command } from './process.ts';
import { cgroupParent, checkComposePlacement, checkLiveQuota, serviceCpus, services, type Service } from './placement.ts';
import { appTag } from './plan.ts';

export const workloadLabel = 'io.fukulow.notify413';

export function stack(kit: string, dir: string, pin: string, project: string, workload: string, record: (row: object) => void) {
  const runtime = join(kit, 'runtime');
  const base = join(runtime, 'compose.yml');
  const override = join(dir, 'compose.override.yml');
  const caddy = join(dir, 'Caddyfile');
  const gate = join(dir, 'migration');
  mkdirSync(gate, { mode: 0o755 });
  const source = readFileSync(join(runtime, 'deploy/Caddyfile'), 'utf8');
  const site = '{$FUKULOW_DOMAIN:localhost} {\n';
  const position = source.lastIndexOf(site);
  if (position < 0) throw new Error('Production Caddy site not found');
  const accessLog = [
    '\tlog {',
    '\t\toutput stdout',
    '\t\tformat filter {',
    '\t\t\twrap json',
    '\t\t\trequest>headers>Cookie delete',
    '\t\t\trequest>headers>Authorization delete',
    '\t\t\tresp_headers delete',
    '\t\t}',
    '\t}',
    '',
  ].join('\n');
  writeFileSync(caddy, source.slice(0, position + site.length) + accessLog + source.slice(position + site.length));
  const setupToken = randomBytes(32).toString('hex');
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
    FUKULOW_VERSION: 'notify413', FUKULOW_DOMAIN: 'localhost', FUKULOW_SETUP_TOKEN: setupToken,
    POSTGRES_APP_PASSWORD: randomBytes(20).toString('hex'), POSTGRES_PASSWORD: randomBytes(20).toString('hex') };
  const dc = (args: string[], input?: string, timeout?: number) => command('docker', [
    'compose', '--env-file', '/dev/null', '--project-directory', runtime, '--project-name', project, '--profile', 'caddy',
    '-f', base, '-f', override, ...args,
  ], { env, input, timeout }).trim();
  const image = appTag;
  const runArgs = ['up', '-d', '--no-build', '--pull', 'never'];
  const wait = ['--wait', '--wait-timeout', '120'];
  const id = (service: Service) => dc(['ps', '--all', '-q', service]);
  const logging = '    logging: { driver: json-file, options: { max-size: "256m", max-file: "2" } }\n';
  const serviceExtra = {
    app: `    image: ${image}\n    ports: ["127.0.0.1::8080"]\n`,
    caddy: `    ports: !override ["127.0.0.1::443"]\n    volumes: [${JSON.stringify(caddy + ':/etc/caddy/Caddyfile:ro')}]\n${logging}`,
    db: '    command: ["postgres", "-c", "shared_preload_libraries=pg_stat_statements"]\n',
    migrate: `    image: ${image}\n    volumes: [${JSON.stringify(gate + ':' + placementGateMount + ':ro')}]\n` +
      `    entrypoint: ${JSON.stringify(['/bin/sh', '-c', placementGateCommand.replaceAll('$', () => '$$'), 'migrate', 'fukulow-server', 'migrate'])}\n`,
  };
  const yaml = services.map(service => `  ${service}:\n    cpuset: "${cpuList(serviceCpus[service])}"\n    cgroup_parent: ${cgroupParent}\n` +
    `    labels: ${JSON.stringify([workload])}\n` + serviceExtra[service]).join('');
  writeFileSync(override, 'services:\n' + yaml);
  const inspect = (...args: string[]) => command('docker', args, { env }).trim();
  function verify(service: Service) {
    const name = id(service);
    const placement = verifyContainer(name, 'server', row => record({ service, ...row }), inspect, undefined, serviceCpus[service]);
    const [nano, quota] = JSON.parse(inspect('inspect', '--format', '[{{.HostConfig.NanoCpus}},{{.HostConfig.CpuQuota}}]', name));
    checkLiveQuota(nano, quota, readFileSync(`/sys/fs/cgroup${placement.cgroup}/cpu.max`, 'utf8'));
    if ((service === 'app' || service === 'migrate') && inspect('inspect', '--format', '{{.Image}}', name) !== pin) {
      throw new Error('Compose app/migrate image is not the pinned image');
    }
    return placement.cgroup;
  }
  const sql = (query: string) => dc(['exec', '-T', 'db', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', 'fukulow'], query);
  return {
    setupToken, sql, verify,
    start() {
      checkComposePlacement(JSON.parse(dc(['config', '--format', 'json'])).services);
      if (inspect('image', 'inspect', '--format', '{{.Id}}', image) !== pin) throw new Error('Release tag changed');
      dc([...runArgs, ...wait, 'db'], undefined, 150_000);
      verify('db');
      dc([...runArgs, '--no-deps', 'migrate']);
      verify('migrate');
      writeFileSync(join(gate, placementGateFile), '', { mode: 0o644 });
      if (inspect('wait', id('migrate')) !== '0') throw new Error('Migration failed');
      dc([...runArgs, ...wait, '--no-deps', 'app', 'caddy'], undefined, 150_000);
      const cgroup = verify('app');
      verify('caddy');
      sql('CREATE EXTENSION pg_stat_statements;');
      const port = dc(['port', 'caddy', '443']).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
      const direct = dc(['port', 'app', '8080']);
      if (!port || !/^127\.0\.0\.1:\d+$/.test(direct)) throw new Error('Stack did not bind loopback');
      return { origin: `https://localhost:${port}`, direct: `http://${direct}`, cgroup: `/sys/fs/cgroup${cgroup}` };
    },
    accessLog(from: number) {
      return inspect('logs', '--since', new Date(from).toISOString(), id('caddy'));
    },
    close() { dc(['down', '--volumes', '--remove-orphans', '--timeout', '30'], undefined, 90_000); },
  };
}
export type Stack = ReturnType<typeof stack>;

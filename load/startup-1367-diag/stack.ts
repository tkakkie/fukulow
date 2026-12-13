import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { kit, root } from './check.ts';
import { httpRead } from './http.ts';
import { config, member, type Arm } from './plan.ts';

export function docker(args: string[], env = process.env, input?: string, timeout = 30_000) {
  // Keep secrets in the child environment or stdin, and out of public errors and logs.
  try {
    return execFileSync('docker', args, {
      cwd: root, env, input, timeout, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 ** 2,
    }).trim();
  } catch (error) {
    const result = error as { code?: string; status?: number; signal?: string };
    const operation = args[0] === 'compose' ? args[11] : args.slice(0, 2).join(' ');
    throw new Error(`Docker ${operation} failed (${result.code ?? result.signal ?? result.status ?? 'unknown status'})`);
  }
}

export function verifyImages(mode: 'replay' | 'timing' = 'replay') {
  for (const [arm, pin] of Object.entries(mode === 'timing' ? { timing: config.timingImage } : config.images)) {
    if (docker(['image', 'inspect', '--format', '{{.Id}}', pin.tag]) !== pin.digest ||
        docker(['image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', pin.digest]) !== pin.source) {
      throw new Error(`Image ID or source label mismatch for ${arm}`);
    }
  }
  for (const image of [config.postgres, config.caddy]) docker(['image', 'inspect', digestReference(image)]);
}

// Docker's containerd image store cannot inspect a name:tag@digest reference; name@digest works in both stores.
export function digestReference(image: string) {
  const match = /^([^@\s]+?)(?::[\w][\w.-]{0,127})?@(sha256:[0-9a-f]{64})$/.exec(image);
  if (!match) throw new Error(`Image pin is not name[:tag]@sha256:<digest>: ${image}`);
  return `${match[1]}@${match[2]}`;
}

type StackImage = Arm | { timing: 'on'; logDir: string } | { timing: 'off' };

export function stack(project: string, image: StackImage, edgePrefix: string, signal: AbortSignal) {
  const token = randomUUID();
  // Prevent inherited Compose and FUKULOW settings from redirecting this disposable stack.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(COMPOSE_|FUKULOW_|POSTGRES_|DIAG_)/.test(key)));
  Object.assign(env, {
    DIAG_IMAGE: typeof image === 'string' ? config.images[image].digest : config.timingImage.digest,
    COMPOSE_DISABLE_ENV_FILE: 'true',
    FUKULOW_VERSION: '0.0.0-diag',
    FUKULOW_DOMAIN: 'localhost',
    FUKULOW_EDGE_PREFIX: edgePrefix,
    FUKULOW_SETUP_TOKEN: token,
    POSTGRES_PASSWORD: randomUUID(),
    POSTGRES_APP_PASSWORD: randomUUID(),
  });
  if (typeof image !== 'string' && image.timing === 'on') {
    Object.assign(env, {
      FUKULOW_MEASUREMENT_SERVER_TIMING: 'on',
      DIAG_CADDYFILE: join(kit, 'Caddyfile'),
      DIAG_CADDY_LOG_DIR: image.logDir,
    });
  }
  const dc = (args: string[], input?: string, timeout?: number) => docker([
    'compose', '--project-name', project, '--env-file', '/dev/null', '--profile', 'caddy',
    '-f', join(root, 'compose.yml'), '-f', join(kit, 'compose.yml'), ...args,
  ], env, input, timeout);
  const sql = (statement: string, timeout?: number) => {
    signal.throwIfAborted();
    return dc(['exec', '-T', 'db', 'psql', '-XqAt', '-U', 'fukulow', '-d', 'fukulow', '-v', 'ON_ERROR_STOP=1'], statement, timeout);
  };
  async function tracking(on: boolean) {
    sql(`ALTER SYSTEM SET pg_stat_statements.track = '${on ? 'top' : 'none'}';
         ALTER SYSTEM SET track_io_timing = '${on ? 'on' : 'off'}'; SELECT pg_reload_conf();`);
    for (let i = 0; i < 20; i++) {
      if (sql("SELECT current_setting('pg_stat_statements.track'), current_setting('track_io_timing');") ===
          (on ? 'top|on' : 'none|off')) return;
      await delay(250, undefined, { signal });
    }
    throw new Error('PostgreSQL did not reload diagnostic statistics settings');
  }
  function port(service: string, internal: string) {
    const binding = dc(['port', service, internal]);
    const match = /^127\.0\.0\.1:(\d+)$/.exec(binding);
    if (!match) throw new Error(`Unexpected port binding for ${service}`);
    return match[1];
  }

  let started = false;
  return {
    project, sql, tracking,
    async start() {
      signal.throwIfAborted();
      started = true;
      const up = ['up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '120'];
      dc([...up, 'db'], undefined, 150_000);
      await tracking(false);
      sql('CREATE EXTENSION pg_stat_statements;');
      dc(up, undefined, 150_000);
      const direct = new URL(`http://127.0.0.1:${port('app', '8080')}`);
      const caddy = new URL(`https://localhost:${port('caddy', '443')}`);
      const send = (path: string, body?: object) => httpRead(caddy, path, { body, signal });
      assert.equal((await send('/api/v1/health')).status, 200, 'Caddy health response');
      const password = `diag-only-${randomUUID()}`;
      const setup = await send('/api/v1/setup', {
        organization_name: 'Bootstrap Seed', name: 'Bootstrap Owner', email: 'seed@example.invalid',
        password, setup_token: token,
      });
      assert.equal(setup.status, 201, 'Bootstrap setup');
      sql(readFileSync(join(root, 'load/hot-plans/seed.sql'), 'utf8'), 600_000);
      sql(`UPDATE accounts SET password_hash = (SELECT password_hash FROM accounts WHERE email = 'seed@example.invalid')
             WHERE email = '${member}';`);
      const login = await send('/api/v1/session', { email: member, password });
      assert.equal(login.status, 200, 'Seed Member sign-in');
      const cookies = login.cookies.map((cookie) => cookie.split(';', 1)[0]);
      assert.ok(cookies.length > 0 && cookies.every((cookie) => cookie.includes('=')), 'Missing Session cookie');
      return { direct, caddy, cookie: cookies.join('; ') };
    },
    stop(timeout = 120_000, verifyTimeout = 30_000) {
      if (!started) return;
      dc(['down', '--volumes', '--remove-orphans', '--timeout', '15'], undefined, timeout);
      if (docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`], undefined, undefined, verifyTimeout)) {
        throw new Error(`Compose containers still exist for ${project}`);
      }
    },
  };
}

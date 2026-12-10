import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { request } from 'node:http';
import { loadavg } from 'node:os';
import { promisify } from 'node:util';
import { docker } from '../slice5/stack.ts';
import { checkIdle } from './host.ts';
import type { Container } from './residual-abort.ts';

const exec = promisify(execFile);

export function diagnosticDocker() {
  const endpoint = process.env.DOCKER_CONTEXT || !process.env.DOCKER_HOST
    ? docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}') : process.env.DOCKER_HOST;
  assert.match(endpoint, /^unix:\/\/\//, 'residual diagnostic needs a local Docker socket');
  const socketPath = endpoint.slice('unix://'.length);
  function get<T>(path: string, signal: AbortSignal) {
    return new Promise<T>((resolve, reject) => {
      const req = request({socketPath, path, signal}, response => {
        let raw = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          raw += chunk;
          if (raw.length > 2 ** 20) req.destroy(new Error('Docker observer response too large'));
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            assert.equal(response.statusCode, 200, 'Docker observer failed');
            resolve(JSON.parse(raw));
          } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end();
    });
  }
  return {
    inspect(id: string, signal: AbortSignal) {
      assert.match(id, /^[a-f0-9]{64}$/);
      return get<Container>(`/containers/${id}/json`, signal);
    },
    async checkHost(ids: string[], pids: number[], signal: AbortSignal) {
      const [list, ps] = await Promise.all([
        get<{Id: string}[]>('/containers/json', signal),
        exec('ps', ['-Ao', 'pid=,command='], {encoding: 'utf8', signal}),
      ]);
      checkIdle(ids, false, loadavg()[2], ps.stdout, list.map(row => row.Id).join('\n'), process.pid, pids.map(String));
    },
    clockTicks() {
      const ticks = Number(execFileSync('getconf', ['CLK_TCK'], {encoding: 'utf8', timeout: 1000}).trim());
      assert.ok(Number.isSafeInteger(ticks) && ticks > 0, 'unreadable system CPU clock ticks');
      return ticks;
    },
  };
}

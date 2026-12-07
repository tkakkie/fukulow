import { statSync } from 'node:fs';
import { get, type IncomingMessage } from 'node:http';
import { isAbsolute } from 'node:path';
import { boundedExec, checkBudget, type CommandBudget } from './bounded-exec.ts';

const dockerInfoFormat = '{"NCPU":{{.NCPU}},"MemTotal":{{.MemTotal}},"OperatingSystem":{{json .OperatingSystem}},' +
  '"Architecture":{{json .Architecture}},"driver":{{json .CgroupDriver}},"version":{{json .CgroupVersion}},"security":{{json .SecurityOptions}}}';

type DockerInfo = { NCPU: number; MemTotal: number; OperatingSystem: string; Architecture: string; driver: string; version: string; security: string[] };

export function dockerPinnedUbuntu(initial: DockerInfo, current: DockerInfo) {
  return [initial, current].every(info => Number.isSafeInteger(info.NCPU) && info.NCPU > 0 &&
    Number.isSafeInteger(info.MemTotal) && info.MemTotal > 0 &&
    /^Ubuntu\b/.test(info.OperatingSystem) && info.Architecture === 'x86_64' &&
    info.driver === 'systemd' && info.version === '2' &&
    Array.isArray(info.security) && !info.security.some(option => option.includes('rootless') || option.includes('userns'))) &&
    initial.NCPU === current.NCPU && initial.MemTotal === current.MemTotal;
}

export function localSocketPath(endpoint: string) {
  const path = endpoint.startsWith('unix://') ? endpoint.slice('unix://'.length) : '';
  if (!isAbsolute(path)) throw new Error('Ubuntu requires a local Unix Docker socket');
  return path;
}

function dockerSocket(path: string) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isSocket()) throw new Error('Ubuntu requires a local Unix Docker socket');
  return { path, dev: stat.dev, ino: stat.ino };
}

export function verifyDockerSocket(socket: ReturnType<typeof dockerSocket>) {
  const { dev, ino } = dockerSocket(socket.path);
  if (dev !== socket.dev || ino !== socket.ino) throw new Error('Ubuntu Docker socket changed during the replay point');
}

export async function readDockerBoundary(budget: CommandBudget) {
  const endpoint = process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT ? process.env.DOCKER_HOST :
    await boundedExec('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], budget);
  const socket = dockerSocket(localSocketPath(endpoint));
  const info: DockerInfo = JSON.parse(await boundedExec('docker', ['info', '--format', dockerInfoFormat], budget));
  verifyDockerSocket(socket);
  return { endpoint, socket, info };
}

const maxContainerListBytes = 16 * 1024 * 1024;

export async function runningContainers(socketPath: string, budget: CommandBudget): Promise<string[]> {
  const operation = 'Docker container list';
  checkBudget(budget, operation);
  const timeout = AbortSignal.timeout(Math.max(0, Math.ceil(budget.deadline - budget.now())));
  const signal = budget.signal ? AbortSignal.any([timeout, budget.signal]) : timeout;
  try {
    // The default list includes running containers, as docker ps does.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ socketPath, path: '/containers/json', agent: false, signal }, resolve).on('error', reject);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error(`Docker container list failed (HTTP ${response.statusCode})`);
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > maxContainerListBytes) throw new Error('Docker container list exceeded its buffer');
      chunks.push(chunk);
    }
    const rows: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    if (!Array.isArray(rows) || !rows.every(row => typeof row?.Id === 'string' && /^[a-f0-9]{64}$/.test(row.Id)))
      throw new Error('Invalid Docker container list');
    const ids: string[] = rows.map(row => row.Id);
    if (new Set(ids).size !== ids.length) throw new Error('Duplicate IDs in Docker container list');
    checkBudget(budget, operation);
    return ids;
  } catch (error) {
    checkBudget(budget, operation);
    throw error;
  }
}

export function containerDifferences(known: readonly string[], running: readonly string[]) {
  return { foreignContainers: running.filter(id => !known.includes(id)),
    missingContainers: known.filter(id => !running.includes(id)) };
}

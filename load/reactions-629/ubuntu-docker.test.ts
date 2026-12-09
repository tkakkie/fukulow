import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { commandBudget, observationFailure } from './bounded-exec.ts';
import { runningContainers } from './ubuntu-docker.ts';

async function dockerSocket(t: TestContext, handle: RequestListener) {
  const dir = mkdtempSync(join(tmpdir(), '629-'));
  const socket = join(dir, 'docker.sock');
  const server = createServer(handle);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, 'listening');
  return socket;
}

test('lists running containers in one Unix socket request with full Docker IDs', async t => {
  const id = 'a'.repeat(64);
  const calls: string[] = [];
  const socket = await dockerSocket(t, (request, response) => {
    calls.push(`${request.method} ${request.url}`);
    response.end(JSON.stringify([{ Id: id, State: 'running' }]));
  });
  assert.deepEqual(await runningContainers(socket, commandBudget()), [id]);
  assert.deepEqual(calls, ['GET /containers/json']);
});

test('rejects failed or malformed Docker list responses', async t => {
  let status = 500;
  let body = '[]';
  const socket = await dockerSocket(t, (_, response) => response.writeHead(status).end(body));
  const list = () => runningContainers(socket, commandBudget());
  await assert.rejects(list(), /HTTP 500/);
  status = 200;
  body = '{';
  await assert.rejects(list(), SyntaxError);
  body = '[{"Id":"abcdef012345"}]';
  await assert.rejects(list(), /Invalid Docker container list/);
});

test('bounds a stalled Docker response by the deadline and by abort', { timeout: 5_000 }, async t => {
  const started: (() => void)[] = [];
  const socket = await dockerSocket(t, (_, response) => {
    response.write('[');
    started.shift()?.();
  });
  const budget = commandBudget();
  await assert.rejects(runningContainers(socket, { ...budget, deadline: budget.now() + 100 }),
    error => observationFailure(error).kind === 'timeout');
  const controller = new AbortController();
  const received = new Promise<void>(resolve => started.push(resolve));
  const pending = runningContainers(socket, commandBudget(controller.signal));
  await received;
  controller.abort();
  await assert.rejects(pending, error => observationFailure(error).kind === 'aborted');
});

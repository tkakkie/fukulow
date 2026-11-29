import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createChildRunner, onOutputMarker, type OnOutput } from './child.ts';

test('child forwards each new chunk and detects split markers within a stream', async () => {
  const child = Object.assign(new EventEmitter(), {
    pid: 1, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true,
  });
  const { run } = createChildRunner({ spawn: () => child, docker: () => '', setTimeout: () => 0, clearTimeout: () => {} });
  const chunks: Parameters<OnOutput>[] = [];
  const matched: string[] = [];
  const sampling = onOutputMarker('SLICE5_SAMPLING', () => matched.push('k6'));
  const timeline = onOutputMarker('\nTOPIC_DATA topics=', () => matched.push('D'));
  const result = run('unused', [], { timeoutMs: 100, onOutput: (chunk, stream) => {
    chunks.push([chunk, stream]);
    sampling(chunk, stream);
    timeline(chunk, stream);
  } });
  child.stdout.emit('data', Buffer.from('prefix TOPIC_DATA topics=0\n'));
  child.stderr.emit('data', Buffer.from('SLICE5_'));
  child.stdout.emit('data', Buffer.from('SAMPLING\nTOPIC_D'));
  assert.deepEqual(matched, []);
  child.stderr.emit('data', Buffer.from('SAMPLING\nSLICE5_SAMPLING\n'));
  assert.deepEqual(matched, ['k6']);
  child.stdout.emit('data', Buffer.from('ATA topics=10\n'));
  child.emit('close', 0, null);
  assert.deepEqual(chunks, [
    ['prefix TOPIC_DATA topics=0\n', 'stdout'], ['SLICE5_', 'stderr'], ['SAMPLING\nTOPIC_D', 'stdout'],
    ['SAMPLING\nSLICE5_SAMPLING\n', 'stderr'], ['ATA topics=10\n', 'stdout'],
  ]);
  assert.deepEqual(matched, ['k6', 'D']);
  const output = await result;
  assert.equal(output.stdout, 'prefix TOPIC_DATA topics=0\nSAMPLING\nTOPIC_DATA topics=10\n');
  assert.equal(output.stderr, 'SLICE5_SAMPLING\nSLICE5_SAMPLING\n');
});

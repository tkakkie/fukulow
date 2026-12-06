import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

export const candidate = 'a'.repeat(40);
const image = 'sha256:' + 'b'.repeat(64);
const binary = 'fixture server binary';
export const binarySha256 = createHash('sha256').update(binary).digest('hex');

export function mockArmRuntime(t: TestContext, containerCommand?: (args: string[], input: string) => string) {
  const command = t.mock.method(childProcess, 'execFileSync', (file: string, args: string[], options: { input?: string }) => {
    if (file === 'git' && args[2] === 'rev-parse') return args[4].slice(0, -'^{commit}'.length);
    if ((file === 'git' && args[2] === 'archive') || file === 'tar') return '';
    assert.equal(file, 'docker');
    switch (args[0]) {
      case 'build': writeFileSync(args[2], image); return '';
      case 'create': assert.equal(args[1], image); return 'build-container';
      case 'cp': assert.equal(args[1], 'build-container:/usr/local/bin/fukulow-server'); writeFileSync(args[2], binary); return '';
      case 'rm': assert.equal(args[1], 'build-container'); return '';
      default:
        assert.ok(containerCommand, `unexpected Docker command: ${args.join(' ')}`);
        return containerCommand(args, options.input ?? '');
    }
  });
  syncBuiltinESMExports();
  t.after(() => {
    command.mock.restore();
    syncBuiltinESMExports();
  });
}

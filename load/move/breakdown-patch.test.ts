import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { breakdownApp, breakdownPatch } from './breakdown-plan.ts';
import { timingNames } from './breakdown-timing-records.ts';

const root = resolve(import.meta.dirname, '../..');
const sourceFiles = [
  'channels/dms/send_access.rs', 'channels/write_access.rs', 'messages/admission.rs', 'messages/commit.rs',
  'messages/mentions.rs', 'messages/search/d3r.rs', 'messages/send.rs', 'messages/send/admitted.rs',
  'messages/send/preparation.rs', 'observability.rs',
].map(file => 'server/src/' + file);
const timerModule = 'server/src/observability/send_breakdown.rs';

// Undo only the binding/scope changes used to insert timers around existing work.
function original(source: string) {
  return source
    .replace('use crate::observability::send_breakdown;\n\n', '')
    .replace('Admission as Rejection, admission, send_breakdown,', 'Admission as Rejection, admission,')
    .replace('use crate::{\n    database::{Checkout, InternalError},\n    observability::send_breakdown,\n};', 'use crate::database::{Checkout, InternalError};')
    .replace('use crate::{channels, observability::send_breakdown};', 'use crate::channels;')
    .replace('use crate::{\n    observability::{self, send_breakdown},\n    shutdown::Work,\n};', 'use crate::{observability, shutdown::Work};')
    .replace(/^    observability::send_breakdown,\n/gm, '')
    .replace(/^pub\(crate\) mod send_breakdown;\n/gm, '')
    .replace(/^    (channel|global)_timing: Option<send_breakdown::Phase>,\n/gm, '')
    .replace(/^            (channel|global)_timing: None,\n/gm, '')
    .replace(/^        self\.(channel|global)_timing = send_breakdown::phase\("(channel|global)_hold"\);\n/gm, '')
    .replace(/^        if let Some\(phase\) = &mut (phase|self\.(channel|global)_timing) \{\n            phase\.stop\(\);\n        }\n/gm, '')
    .replace(/^ +let (mut phase|phase|_phase) = (crate::observability::)?send_breakdown::phase\("[a-z_]+"\);\n/gm, '')
    .replace(/^ +drop\(phase\);\n/gm, '')
    .replace(/^ +send_breakdown::committed\(\);\n/gm, '')
    .replace(/^ +let timing = send_breakdown::capture\(\);\n/gm, '')
    .replace('        let prepare = move |stopped: &AtomicBool| {\n            send_breakdown::blocking(timing, || prepare(stopped))\n        };\n', '')
    .replace(/^ +let execution = send_breakdown::scope\(send_breakdown::capture\(\), execution\);\n/gm, '')
    .replace('    let diagnostic_id = send_breakdown::request_id(&request);\n    let work = async move {',
      '    async move {')
    .replace('    .instrument(span);\n    send_breakdown::request(diagnostic_id, work).await',
      '    .instrument(span)\n    .await')
    .replace('    let normalized = normalize(body, stopped)?;\n    Terms::new(normalized, stopped)',
      '    Terms::new(normalize(body, stopped)?, stopped)')
    .replace('    let prepared = delivery\n        .send_preparation\n        .prepare(lane, input, &delivery.work)\n        .await?;\n    let (permit, prepared) = prepared.admit().await?;',
      '    let (permit, prepared) = delivery\n        .send_preparation\n        .prepare(lane, input, &delivery.work)\n        .await?\n        .admit()\n        .await?;')
    .replace(/    let exists = existing\(([^]*?)    \.await\?\n    \.is_some\(\);\n    if exists \{/,
      '    if existing($1    .await?\n    .is_some()\n    {');
}

test('Send breakdown patch applies to HEAD and the image pin with only instrumentation hunks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'send-breakdown-patch-'));
  const patch = join(root, breakdownPatch);
  const index = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: index });
  try {
    for (const base of ['HEAD', breakdownApp]) {
      git('read-tree', base);
      git('apply', '--cached', '--check', '--whitespace=error', patch);
      git('apply', '--cached', '--whitespace=error', patch);
      assert.equal(git('diff', '--cached', '--summary', base).trim(), `create mode 100644 ${timerModule}`);
      assert.deepEqual(git('diff', '--cached', '--name-only', base).trim().split('\n').sort(), [...sourceFiles, timerModule].sort());
      for (const path of sourceFiles) {
        assert.equal(original(git('show', ':' + path)), git('show', base + ':' + path), path);
      }
      assert.doesNotMatch(git('show', ':' + timerModule), /sqlx|crate::(?:database|messages|channels|auth)\b/);
    }
    const hooks = [...readFileSync(patch, 'utf8').matchAll(/^\+[^\n]*send_breakdown::phase\("([a-z_]+)"\)/gm)].map(match => match[1]);
    assert.deepEqual(hooks.sort(), [...timingNames].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('instrumentation normalisation preserves a changed SQL statement and changed release order', () => {
  const sql = '        tx.connection_mut()?.execute(sql).await?;\n';
  assert.equal(original('        let phase = send_breakdown::phase("begin");\n' + sql + '        drop(phase);\n'), sql);
  assert.notEqual(original(sql.replace('execute(sql)', 'execute("BEGIN")')), sql);
  const releases = '        drop(self.global.take());\n        drop(self.channel.take());\n';
  assert.notEqual(original('        drop(self.channel.take());\n        drop(self.global.take());\n'), releases);
});

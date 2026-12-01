import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { postgresImage } from '../../slice5/part-d.ts';
import { probeRevisions, rustArms } from './config.ts';
import { applyPatch, checkRustPatches, imageSpec, patchFor, withArchive, withPinnedStacks } from './images.ts';

const pgPin = 'postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42';
const sourcePaths = ['server/src/messages.rs', 'server/src/messages'];

test('Rust probe images are tied to the complete revision and timing patch; the compose pin is shared', async () => {
  assert.deepEqual(rustArms.map(arm => probeRevisions[arm]), [
    'b975ffa0de92a256ffeb82f63af798e4c41f00f4',
    '546a73a513c46f19acb116880c14fe5432cc25f6',
    'c48f9ab815e5266fdb859aa41dcec44c72ebaceb',
  ]);
  await checkRustPatches();
  const tags = new Set(rustArms.map(arm => {
    const { tag, labels, revision, patchHash } = imageSpec(arm);
    assert.equal(labels['org.opencontainers.image.revision'], probeRevisions[arm]);
    assert.equal(labels['io.fukulow.515-send.classification'], 'DIAGNOSTIC');
    const digest = createHash('sha256').update(readFileSync(patchFor(revision))).digest('hex');
    assert.equal(patchHash, digest);
    assert.equal(labels['io.fukulow.515-send.patch-sha256'], digest);
    assert.ok(tag.endsWith(`${revision.slice(0, 12)}-${digest.slice(0, 12)}`));
    return tag;
  }));
  assert.equal(tags.size, rustArms.length);
  await withPinnedStacks(rustArms, sourceFor => {
    assert.deepEqual(rustArms.map(arm => postgresImage(sourceFor(arm))), [pgPin, pgPin, pgPin]);
  });
  await withArchive(probeRevisions.S, sourcePaths, source =>
    assert.throws(() => applyPatch(source, probeRevisions.R, true), /git apply --check/));
  await withArchive(probeRevisions.R, sourcePaths, source =>
    assert.throws(() => applyPatch(source, probeRevisions.S, true), /git apply --check/));
});

// Remove only the probe fields, timestamps, and trace calls. All preexisting
// source must then match byte-for-byte, including SQL strings and await order.
function withoutTiming(source: string) {
  return source
    .replaceAll(/^mod send_probe;\n/gm, '')
    .replaceAll(/^ +let probe_[a-z_]+ = (?:std::time::Instant::now\(\)|probe_started\.elapsed\(\)|self\.probe_(?:channel|global)_acquired\.map\(\|_\| std::time::Instant::now\(\)\));\n/gm, '')
    .replaceAll(/^ +(?:super|crate::messages)::send_probe::record\("(?:commit|preparation|advisory_lock_wait|message_insert|term_insert)", probe_started\);\n/gm, '')
    .replaceAll(/^ +probe_(?:channel|global)_acquired: (?:None|Option<std::time::Instant>),\n/gm, '')
    .replaceAll(/^        if send \{\n            let ended = super::send_probe::record\("(channel|global)_wait", probe_started\);\n            (?:permit|self)\.probe_\1_acquired = (?:acquired|\1_permit)\.as_ref\(\)\.ok\(\)\.map\(\|_\| ended\);\n        }\n/gm, '')
    .replaceAll(/^        if let \(Some\(start\), Some\(end\)\) = \(self\.probe_(channel|global)_acquired, probe_\1_end\) \{\n            super::send_probe::record_between\("(?:channel_slot_hold|writer_slot_hold)", start, end\);\n        }\n/gm, '')
    .replace('    let worker = async move {', '    let message = tokio::spawn(async move {')
    .replace('    };\n    let message = tokio::spawn(super::send_probe::run(\n        key.2,\n        probe_started,\n        probe_preflight,\n        worker,\n    ))\n', '    })\n')
    .replace("    probe_phases: [(&'static str, std::time::Instant, std::time::Instant); 4],\n", '')
    .replace('                probe_phases: [\n                    ("preparation_wait", probe_wait, probe_worker),\n' +
      '                    ("preparation", probe_worker, probe_worker_end),\n                    ("normalization", probe_normalize, probe_grams),\n' +
      '                    ("gram_dedup", probe_grams, probe_grams_end),\n                ],\n', '')
    .replace('            .inspect(|prepared| {\n                for (phase, start, end) in prepared.probe_phases {\n' +
      '                    super::super::send_probe::record_between(phase, start, end);\n                }\n            })\n', '');
}

const timingModule = 'server/src/messages/send_probe.rs';
for (const arm of ['S', 'R'] as const) {
  test(`${arm} changes only timestamps and trace plumbing on its pinned tree`, async () => {
    const revision = probeRevisions[arm];
    const paths = ['messages.rs', 'messages/admission.rs', 'messages/commit.rs', 'messages/search/d3r.rs',
      'messages/send.rs', 'messages/send/admitted.rs', ...(arm === 'R' ? ['messages/send/preparation.rs'] : [])]
      .map(path => `server/src/${path}`);
    const patch = readFileSync(patchFor(revision), 'utf8');
    assert.deepEqual([...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map(m => m[1]), [...paths, timingModule].sort());
    assert.ok(!patch.includes('deleted file mode'));
    const expected = await withArchive(probeRevisions.A, sourcePaths, source => {
      applyPatch(source, probeRevisions.A, false);
      return readFileSync(join(source, timingModule), 'utf8')
        .replace('    let ended = Instant::now();\n    let _ = SEND_PHASES',
          '    let ended = Instant::now();\n    record_between(phase, started, ended);\n    ended\n}\n\n' +
          "pub(super) fn record_between(phase: &'static str, started: Instant, ended: Instant) {\n    let _ = SEND_PHASES")
        .replace('    });\n    ended\n}', '    });\n}');
    });
    await withArchive(revision, sourcePaths, source => {
      const before = paths.map(path => readFileSync(join(source, path), 'utf8'));
      applyPatch(source, revision, false);
      for (const [i, path] of paths.entries()) {
        const patched = readFileSync(join(source, path), 'utf8');
        assert.notEqual(patched, before[i], path);
        assert.equal(withoutTiming(patched), before[i], path);
      }
      assert.equal(readFileSync(join(source, timingModule), 'utf8'), expected);
    });
  });
}

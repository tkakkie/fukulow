import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tests = 'server/src/realtime/tests';
const probe = 'reconnect_probe';
const source = fileURLToPath(new URL(`../../${tests}/`, import.meta.url));
export const oldProbe = '0c78225';
export const portedTest = 'realtime::tests::reconnect_probe::measure_popular_channel_watermark_reconnects';
export const legacyTest = 'realtime::tests::watermark_measurement::measure_popular_channel_watermark_reconnects';

export function git(root: string, ...args: string[]): string {
  // Let synchronous worktree operations finish before the driver handles a terminal signal.
  const options = { cwd: root, encoding: 'utf8' as const, detached: true };
  const result = spawnSync('git', args, options);
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `git ${args[0]} failed`, { cause: result.error ?? result.signal });
  }
  return result.stdout.trim();
}

function has(worktree: string, text: string, ...paths: string[]): boolean {
  const result = spawnSync('git', ['grep', '-q', '-F', '-e', text, 'HEAD', '--', ...paths], { cwd: worktree });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git grep failed for ${text}`, { cause: result.error ?? result.stderr?.toString() });
}

function replace(file: string, original: string, replacement: string): void {
  const contents = readFileSync(file, 'utf8');
  if (contents.split(original).length !== 2) throw new Error(`unexpected source for ${file}`);
  writeFileSync(file, contents.replace(original, () => replacement));
}

function historicalFixture(worktree: string): string {
  const events = has(worktree, 'fn take_watermark_events(', 'server/src/messages/delivery.rs');
  const timing = has(worktree, 'as watermark_timing_snapshot', 'server/src/observability.rs');
  return `use super::super::{Fixture, PgPool, Uuid};
use serde_json::{Value, json};

pub(super) const PER_CONNECTION_ATTRIBUTION: bool = false;

pub(super) async fn fixture(pool: &PgPool, production: bool, role: Option<&str>) -> Fixture {
    assert!(!production && role.is_none(), "historical probe requires lifted limits and the historical fixture role");
    super::super::fixture(pool).await
}

pub(super) fn distribution(_: usize, production: bool) -> Value {
    assert!(!production);
    json!({"accounts": 1, "mapping": "one_shared_account"})
}

pub(super) fn admission_rejections(${events ? 'f: &Fixture, organization: Uuid, channel: Uuid' : '_: &Fixture, _: Uuid, _: Uuid'}) -> (Option<usize>, Option<usize>) {
    ${events ? `let mut storm = 0;
    let mut sampler = 0;
    for (org, chan, event) in f.state.message_delivery.take_watermark_events(&f.state.pool) {
        if matches!(event, "channel_rejection" | "global_rejection") {
            storm += usize::from((org, chan) == (f.organization, f.channel));
            sampler += usize::from((org, chan) == (organization, channel));
        }
    }
    (Some(storm), Some(sampler))` : '(None, None)'}
}

pub(super) fn watermark_timing() -> Option<Vec<u64>> {
    ${timing ? 'Some(serde_json::from_str(&crate::observability::watermark_timing_snapshot()).unwrap())' : 'None'}
}
`;
}

function historicalWire(worktree: string): string {
  const rawDelivery = has(worktree, 'fn websocket_delivery_next<', 'server/src/websocket_test_support.rs');
  const generation = has(worktree, 'history_generation: Option<Uuid>', 'server/src/realtime.rs', 'api-types/src/lib.rs');
  return `pub(super) use super::super::scoped_path;
use super::super::{ClientMessage, Uuid};

pub(super) fn subscribe_command(channel: Uuid) -> ClientMessage {
    ClientMessage::Subscribe { channel_id: channel, after_seq: 0${generation ? ', history_generation: None' : ''} }
}
${rawDelivery ? 'pub(super) use crate::websocket_test_support::websocket_delivery_next;' : `use super::super::Client;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite;

pub(super) async fn websocket_delivery_next(client: &mut Client, _: Option<&[u8]>) -> Option<Result<tungstenite::Message, tungstenite::Error>> {
    loop {
        match client.next().await? {
            Ok(tungstenite::Message::Ping(_)) => {
                if let Err(error) = client.flush().await {
                    return Some(Err(error));
                }
            }
            Ok(tungstenite::Message::Pong(_)) => {}
            frame => return Some(frame),
        }
    }
}`}
`;
}

export function installProbe(worktree: string, probeSource = source): void {
  const directory = join(worktree, tests);
  mkdirSync(join(worktree, 'web/dist'), { recursive: true });
  const module = join(directory, `${probe}.rs`);
  cpSync(join(probeSource, `${probe}.rs`), module);
  cpSync(join(probeSource, probe), join(directory, probe), { recursive: true });
  const parent = join(worktree, `${tests}.rs`);
  const contents = readFileSync(parent, 'utf8');
  if (!contents.includes(`mod ${probe};`)) writeFileSync(parent, `${contents}\nmod ${probe};\n`);
  writeFileSync(join(directory, probe, 'fixture.rs'), historicalFixture(worktree));
  writeFileSync(join(directory, probe, 'wire_compat.rs'), historicalWire(worktree));
  if (!has(worktree, 'fukulow-test', 'server/Cargo.toml')) {
    replace(module, 'let mut summary = crate::test_support::run(run(pool)).await;', 'let mut summary = run(pool).await;');
  }
  if (has(worktree, 'rand = "=0.9.', 'server/Cargo.toml')) {
    replace(join(directory, probe, 'recovery.rs'), 'RngExt', 'Rng');
  }
}

export function prepareOldProbe(root: string, worktree: string): void {
  git(root, 'worktree', 'add', '--detach', worktree, oldProbe);
  try {
    installProbe(worktree);
    replace(join(worktree, 'server/src/messages/admission.rs'),
      'const CHANNEL_WATERMARK_CAP: usize = 2;', 'const CHANNEL_WATERMARK_CAP: usize = 4;');
    const legacy = join(worktree, tests, 'watermark_measurement.rs');
    replace(legacy, 'use super::*;', `use super::*;

#[path = "reconnect_probe/pg_statements.rs"]
mod pg_statements;`);
    replace(legacy, 'let workers = 128;\n        let rounds = 40;', `let workers = std::env::var("WORKERS").map_or(128, |value| value.parse().unwrap());
        let rounds = std::env::var("ATTEMPTS").map_or(40, |value| value.parse().unwrap());
        assert!(workers > 0 && rounds > 0);
        let capture = if std::env::var("RECONNECT_PG_STAT_STATEMENTS").as_deref() == Ok("1") {
            Some(pg_statements::Capture::start(&pool).await)
        } else {
            None
        };`);
    replace(legacy, 'stats.report("throughput", start.elapsed());',
      `let elapsed = start.elapsed();
        let capture = match capture {
            Some(capture) => capture.finish(stats.latencies.len()).await,
            None => serde_json::Value::Null,
        };
        stats.report("throughput", elapsed);
        println!("\\n{}", serde_json::json!({
            "record": "reconnect_legacy_sql",
            "phase": "throughput",
            "pg_stat_statements": capture,
        }));`);
  } catch (error) {
    git(root, 'worktree', 'remove', '--force', worktree);
    throw error;
  }
}

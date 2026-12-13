import assert from 'node:assert/strict';
import { parseServerTiming, requestId } from './timing-headers.ts';

// Both header maps are removed wholesale. Only these two response values are copied back.
const accessLog = `
@outside_timing not path /api/v1/orgs/*/startup /api/v1/orgs/*/initial-timeline
log_skip @outside_timing
log {
output file /diag-log/caddy-timing.jsonl {
roll_disabled
}
format filter {
wrap json {
time_key ""
level_key ""
name_key ""
message_key ""
duration_format ms
}
fields {
request delete
resp_headers delete
bytes_read delete
user_id delete
write_error delete
}
}
}
log_append upstream_latency_ms {http.reverse_proxy.upstream.latency_ms}
log_append upstream_duration_ms {http.reverse_proxy.upstream.duration_ms}
log_append request_id {http.response.header.X-Fukulow-Request-Id}
log_append server_timing {http.response.header.Server-Timing}
`.trim();

export const caddyLogFile = 'caddy-timing.jsonl';

export function checkCaddyfile(diagnostic: string, production: string) {
  const normalize = (value: string) => value.split('\n').map((line) => line.trim()).filter(Boolean).join('\n');
  const site = '\n{$FUKULOW_DOMAIN:localhost} {\n';
  const expected = normalize(production).replace(site, site + accessLog + '\n');
  assert.notEqual(expected, normalize(production), 'Pinned Caddy site not found');
  assert.equal(normalize(diagnostic) === expected, true, 'Diagnostic Caddyfile differs from the checked access-log allow-list');
}

const logFields = ['duration', 'status', 'size', 'upstream_latency_ms', 'upstream_duration_ms',
  'request_id', 'server_timing'];

function numeric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function upstreamMs(value: unknown) {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.exec(value)?.[0] === value) value = Number(value);
  return numeric(value) ? value : undefined;
}

export function parseCaddyLog(contents: string) {
  let invalidLines = 0;
  const records = contents.split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          Object.keys(row).some((key) => !logFields.includes(key))) {
        invalidLines++;
        return [];
      }
      const id = requestId(row.request_id);
      const app = parseServerTiming(row.server_timing);
      const { duration, status, size } = row;
      if (!id) return [];
      const latency = upstreamMs(row.upstream_latency_ms);
      const upstream = upstreamMs(row.upstream_duration_ms);
      const timing = app && status === 200 && numeric(duration) && numeric(size) &&
          latency !== undefined && upstream !== undefined
        ? { app, duration, status, size, latency, upstream } : undefined;
      return [{ requestId: id, timing }];
    } catch {
      invalidLines++;
      return [];
    }
  });
  return { records, invalidLines };
}

export type CaddyRecord = ReturnType<typeof parseCaddyLog>['records'][number];


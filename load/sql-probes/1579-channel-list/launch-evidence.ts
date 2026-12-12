import { spawnSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import type { ComposeContext } from '../../slice5/stack.ts';
import { captureErrorDetail } from '../519-unread-counts/counts-explain-error.ts';
import { files } from './report.ts';

const artifactLimit = 2048;
const errorLimit = 512;
const credentialKey = String.raw`[\w.-]*(?:password|token)\b`;
const credentialLabel = String.raw`${credentialKey}["']?(?:[ \t]*[=:][ \t]*|[ \t]+(?=e?["']))|--${credentialKey}[ \t]+`;
const credentialValue = String.raw`"(?:\\.|[^"\\\r\n])*(?:"|$)|e?'(?:\\.|''|[^'\\\r\n])*(?:'|$)|\S+`;
const credential = new RegExp(String.raw`(?<![\w.-])(${credentialLabel})(?:${credentialValue})`, 'gim');

function redact(text: string, secrets: readonly (string | undefined)[]) {
  text = stripVTControlCharacters(text);
  for (const secret of secrets) {
    if (secret) text = text.replaceAll(secret, '[redacted]');
  }
  return text
    .replace(/(\b(?:Bearer|Basic)[ \t]+)[^\s,;]+/gi, '$1[redacted]')
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^/\s]+@/gi, '$1[redacted]@')
    .replace(credential, '$1[redacted]')
    .replace(/\b[\da-f]{64}\b/gi, '[redacted]');
}

function tail(text: string, limit: number) {
  const bytes = Buffer.from(text.trimEnd());
  let start = Math.max(0, bytes.length - limit);
  if (start) {
    const newline = bytes.indexOf(0x0a, start - 1);
    if (newline !== -1) start = newline + 1;
    // An overlong final line can start mid-character after truncation.
    while ((bytes[start] & 0xc0) === 0x80) start++;
  }
  return bytes.subarray(start).toString('utf8');
}

function stderr(error: unknown) {
  if (typeof error !== 'object' || error === null || !('stderr' in error)) return '';
  return typeof error.stderr === 'string' || Buffer.isBuffer(error.stderr) ? error.stderr.toString() : '';
}

function dbLogs(context?: ComposeContext) {
  if (!context) return 'Database logs unavailable before Compose setup';
  const result = spawnSync('docker', [...context.compose, 'logs', '--no-color', '--tail', '100', 'db'], {
    env: context.env, encoding: 'utf8', timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) return 'Database logs unavailable (could not collect Compose output)';
  return [result.stdout, result.stderr].filter(Boolean).join('\n') ||
    (result.status === 0 ? '' : 'Database logs unavailable (Compose logs failed)');
}

export function launchEvidence(dir: string, error: unknown, context?: ComposeContext) {
  const env = context?.env;
  const secrets = [env?.LOAD_DB_PASSWORD, env?.LOAD_APP_PASSWORD, env?.LOAD_SETUP_TOKEN];
  const composeTail = tail(redact(stderr(error), secrets), artifactLimit);
  const detail = redact(captureErrorDetail(error), secrets);
  const recordedTail = tail(composeTail, errorLimit);
  const artifacts = files(dir);
  let saved = true;
  for (const [name, contents] of [
    ['compose-stderr.log', () => composeTail],
    ['db-logs.log', () => tail(redact(dbLogs(context), secrets), artifactLimit)],
  ] as const) {
    try { artifacts.text(name, contents()); } catch { saved = false; }
  }
  return detail + (recordedTail ? '\nstderr:\n' + recordedTail : '') + (saved ? '' : '\nCould not save all stack launch evidence');
}

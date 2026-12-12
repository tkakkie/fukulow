import { captureErrorDetail } from '../519-unread-counts/counts-explain-error.ts';

const stderrLimit = 2048;
const credentialKey = String.raw`[\w.-]*(?:password|token)\b`;
const credentialLabel = String.raw`${credentialKey}["']?(?:[ \t]*[=:][ \t]*|[ \t]+(?=["']))|--${credentialKey}[ \t]+`;
const credentialValue = String.raw`"(?:\\.|[^"\\\r\n])*(?:"|$)|'(?:\\.|''|[^'\\\r\n])*(?:'|$)|\S+`;
const credential = new RegExp(String.raw`(?<![\w.-])(${credentialLabel})(?:${credentialValue})`, 'gim');

function redact(text: string) {
  return text
    .replace(/(\b(?:Bearer|Basic)[ \t]+)[^\s,;]+/gi, '$1[redacted]')
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^/\s]+@/gi, '$1[redacted]@')
    .replace(credential, '$1[redacted]')
    // psql can echo raw hex Session tokens from the seed's SQL.
    .replace(/\b[\da-f]{64}\b/gi, '[redacted]');
}

export function armErrorDetail(error: unknown): string {
  const detail = captureErrorDetail(error);
  if (detail !== 'command failed') return redact(error instanceof Error ? error.message : String(error));
  if (typeof error !== 'object' || error === null || !('stderr' in error)) return detail;
  const { stderr } = error;
  if (typeof stderr !== 'string' && !Buffer.isBuffer(stderr)) return detail;

  const bytes = Buffer.from(redact(stderr.toString()).trimEnd());
  if (!bytes.length) return detail;
  let start = Math.max(0, bytes.length - stderrLimit);
  if (start) {
    const newline = bytes.indexOf(0x0a, start - 1);
    if (newline !== -1) start = newline + 1;
    // A single overlong final line can start mid-character after truncation.
    while ((bytes[start] & 0xc0) === 0x80) start++;
  }
  return `${detail}\nstderr:\n${bytes.subarray(start).toString('utf8')}`;
}

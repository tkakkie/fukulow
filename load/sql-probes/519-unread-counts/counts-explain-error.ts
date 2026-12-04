export function captureErrorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith('Command failed:') ||
    (typeof error === 'object' && error !== null && ('cmd' in error || 'output' in error || 'status' in error))) {
    return 'command failed';
  }
  return message.replace(/PGPASSWORD=\S+/g, 'PGPASSWORD=[redacted]');
}

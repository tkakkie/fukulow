export const walTimeoutCode = 1050;

// k6 2.4.0's network codes. Reserved codes and request/configuration errors are invalid.
export const walTransportCodes = [
  1000, 1010, walTimeoutCode, 1100, 1101,
  1200, 1201, 1202, 1210, 1211, 1212, 1213, 1220, 1300, 1301, 1310, 1311, 1600,
  // Each HTTP/2 family has a generic code plus 14 protocol error codes.
  ...[1610, 1630, 1650].flatMap(base => Array.from({length: 15}, (_, offset) => base + offset)),
];
const transportCodes = new Set(walTransportCodes);

type WalSendResponse = {status: number; error_code?: number; error?: string};

export function walSendOutcome(response: WalSendResponse | null | undefined) {
  if (!response) return 'unexpected';
  const {status, error_code: code, error} = response;
  if (status === 201 && (code === 0 || code === undefined)) return 'accepted';
  if ((status === 429 || status === 500 || status === 503) &&
      (code === 0 || code === undefined || code === 1000 + status)) return status;
  if (status !== 0 || code === undefined || !transportCodes.has(code) || !error?.trim()) return 'unexpected';
  // k6 also uses 1000 for non-network errors such as a canceled context.
  if (code === 1000 && error !== 'EOF' && error !== 'unexpected EOF') return 'unexpected';
  return code;
}

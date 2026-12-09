export const walTimeoutCode = 1050;

// k6 2.4.0's plain HTTP network codes, including transient DNS failures.
export const walTransportCodes = [
  1000, 1010, walTimeoutCode, 1100, 1200, 1201, 1202, 1210, 1211, 1212, 1213, 1220,
];
const transportCodes = new Set(walTransportCodes);

type WalSendResponse = {status: number; error_code?: number; error?: string};

function isHttp1ConnectionClose(error: string) {
  // k6 normally unwraps Go errors. Match only known connection-close texts if a wrapper survives.
  const cause = error.replace(/^Post "http:\/\/app:8080\/[^"\r\n]*": /, '');
  return cause === 'http: server closed idle connection' ||
    cause === "http: can't write HTTP request on broken connection" ||
    /^(?:(?:net\/http: HTTP\/1\.x transport connection broken|net\/http: Transport failed to read from server): )?(?:EOF|unexpected EOF)$/.test(cause);
}

export function walSendOutcome(response: WalSendResponse | null | undefined) {
  if (!response) return 'unexpected';
  const {status, error_code: code, error} = response;
  if (status === 201 && (code === 0 || code === undefined)) return 'accepted';
  if ((status === 429 || status === 500 || status === 503) &&
      (code === 0 || code === undefined || code === 1000 + status)) return status;
  if (status !== 0 || code === undefined || !transportCodes.has(code) || !error?.trim()) return 'unexpected';
  // k6 also uses 1000 for non-network errors such as a canceled context.
  if (code === 1000 && !isHttp1ConnectionClose(error)) return 'unexpected';
  return code;
}

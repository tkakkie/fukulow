import { consecutivePositions } from '../events.ts';

// Each position carries the result of the surface's hydration check.
type Position = { readonly seq: number; readonly hydrated: boolean };
type Outcome = {
  readonly transportError: boolean;
  readonly afterSeq: number;
  readonly positions: readonly Position[];
};
type PageBounds = { readonly requested: number; readonly throughSeq: number };
export type RequestOutcome = Outcome & (
  | { readonly surface: 'websocket'; readonly caughtUpSeq: number | null; readonly expectedDepth: number }
  | (PageBounds & { readonly surface: 'rest-50' | 'rest-200'; readonly status: number })
  | (PageBounds & { readonly surface: 'shared-refill'; readonly sqlSucceeded: boolean })
);

export function incompleteRequest(request: RequestOutcome): boolean {
  if (request.transportError || !Number.isSafeInteger(request.afterSeq) || request.afterSeq < 0 ||
      Array.from(request.positions).some(position => position?.hydrated !== true)) return true;

  let expected: number;
  if (request.surface === 'websocket') {
    if (request.caughtUpSeq === null || !Number.isSafeInteger(request.caughtUpSeq) ||
        !Number.isSafeInteger(request.expectedDepth) || request.expectedDepth < 0) return true;
    expected = request.caughtUpSeq - request.afterSeq;
    if (expected < request.expectedDepth) return true;
  } else {
    const succeeded = request.surface === 'shared-refill' ? request.sqlSucceeded : request.status === 200;
    if (!succeeded || !Number.isSafeInteger(request.requested) || request.requested <= 0 ||
        !Number.isSafeInteger(request.throughSeq) || request.throughSeq < request.afterSeq) return true;
    expected = Math.min(request.requested, request.throughSeq - request.afterSeq);
  }

  return request.positions.length !== expected ||
    !consecutivePositions(request.positions.map(position => position.seq), request.afterSeq, request.afterSeq + expected);
}

export function judgeRequests(requests: readonly RequestOutcome[]) {
  const incomplete = Array.from(requests).flatMap((request, index) => !request || incompleteRequest(request) ? [index] : []);
  return { status: incomplete.length ? 'INVALID' as const : 'PASS' as const, incomplete };
}

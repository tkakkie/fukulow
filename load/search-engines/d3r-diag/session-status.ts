import type { Check } from './measurement.ts';

export function sessionStatus(valid1394: boolean, valid1395: boolean) {
  const valid = valid1394 && valid1395;
  return {
    valid,
    status: valid ? 'completed' : 'INVALID',
    exitCode: valid ? 0 : 1,
    issueValidity: {1394: valid1394 ? 'VALID' : 'INVALID', 1395: valid1395 ? 'VALID' : 'INVALID'},
  } as const;
}

export function checkedSession(checks: Check[]) {
  const valid = (issue: 1394 | 1395) => checks.every(check => check.ok || check.issue !== undefined && check.issue !== issue);
  return sessionStatus(valid(1394), valid(1395));
}

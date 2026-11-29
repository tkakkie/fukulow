export function measurementSession(explicitSession: string | undefined, launchSession: string | undefined, m1: boolean) {
  if (launchSession && explicitSession && launchSession !== explicitSession) {
    if (m1) return explicitSession;
    throw new Error('--session must match FUKULOW_LAUNCH_SESSION');
  }
  return launchSession || explicitSession || '';
}

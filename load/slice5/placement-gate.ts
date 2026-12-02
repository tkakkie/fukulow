export const placementGateMount = '/slice5-gate';
export const placementGateFile = 'start-client';
export const placementGateCommand = `while [ ! -f ${placementGateMount}/${placementGateFile} ]; do sleep 0.05; done; exec "$@"`;

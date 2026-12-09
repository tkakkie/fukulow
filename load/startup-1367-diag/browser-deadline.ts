import { budget, pairBudget, type Pair } from './browser-matrix.ts';

export function canLaunch(elapsed: number, pair: Pair) {
  return elapsed < budget.stopLaunchMs && elapsed + pairBudget(pair.row) <= budget.stopLaunchMs;
}

export function bounded<T>(action: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    action.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

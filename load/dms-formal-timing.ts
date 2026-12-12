export const shortTiming = { ramp: 15, warm: 15, drain: 90, lead: 15, arrivalTail: 5 };
export const rehearsalCoreSeconds = 30;

export function receiptBucket(sent: number, from: number, to: number) {
  // Start a new bucket at the core end even when the final core bucket is short.
  const anchor = sent < to ? from : to;
  return anchor + Math.floor((sent - anchor) / 60_000) * 60_000;
}

export function overheadTiming(short: boolean, shortCore: number) {
  const ramp = short ? shortTiming.ramp : 300;
  const warm = short ? shortTiming.warm : 300;
  const core = short ? shortCore : 300;
  return { ramp, warm, core, seconds: short ? warm + core + shortTiming.arrivalTail : 605 };
}

export function shortSchedule(now: number, core: number) {
  const epoch = now + shortTiming.lead * 1000;
  const from = epoch + (shortTiming.ramp + shortTiming.warm) * 1000;
  const to = from + core * 1000;
  return { epoch, until: to + shortTiming.drain * 1000, from, to };
}

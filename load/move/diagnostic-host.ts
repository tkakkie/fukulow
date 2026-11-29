import { platform } from 'node:os';
import { hostRecord } from '../harness-core/host-record.ts';
import { thermalSample, type ThermalSample } from '../harness-core/thermal.ts';

const sampleSeconds = 5;

export function captureUbuntuHost(diskPath: string) {
  if (platform() !== 'linux') return undefined;
  const record = () => {
    try { return hostRecord(diskPath); } catch { return null; }
  };
  const before = record();
  const samples: ((ThermalSample | { at: string; error: string }) & { monoMs: number })[] = [];
  const tick = () => {
    const at = new Date(), monoMs = performance.now();
    try {
      samples.push({ ...thermalSample(at), monoMs });
    } catch {
      samples.push({ at: at.toISOString(), monoMs, error: 'thermal sample failed' });
    }
  };
  tick();
  const timer = setInterval(tick, sampleSeconds * 1000);
  const pause = () => clearInterval(timer);
  return { pause, finish() {
    pause();
    return { before, after: record(), sampleSeconds, samples };
  } };
}

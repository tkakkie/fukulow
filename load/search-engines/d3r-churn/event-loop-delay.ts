import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { writeDiagnosticJson } from './diagnostic-artifact.ts';

const resolutionMs = 10;
const histogramIntervalMs = 1000;
const tailMs = 5000;
const probeIntervalMs = 20;

export function eventLoopDelay(startedMonoMs: number, seconds: number, now = () => performance.now()) {
  const cutoffMs = seconds * 1000;
  const elapsed = () => now() - startedMonoMs;
  const monitor = monitorEventLoopDelay({resolution: resolutionMs});
  const histograms: {fromMs: number; toMs: number; count: number;
    delayNs: {min: number; p50: number; p95: number; p99: number; max: number;
      percentiles: [percentile: number, delayNs: number][]} | null}[] = [];
  const probes: {dueMs: number; firedMs: number; driftMs: number}[] = [];
  let fromMs = elapsed();
  let stoppedMs: number | undefined;
  let pendingProbeMs: number | null = Math.max(0, cutoffMs - tailMs);
  let probe: ReturnType<typeof setTimeout>;
  function snapshot(toMs: number) {
    const {count} = monitor;
    histograms.push({fromMs, toMs, count, delayNs: count ? {min: monitor.min, p50: monitor.percentile(50),
      p95: monitor.percentile(95), p99: monitor.percentile(99), max: monitor.max,
      percentiles: [...monitor.percentiles]} : null});
    monitor.reset();
    fromMs = toMs;
  }
  function armProbe(dueMs: number) {
    pendingProbeMs = dueMs;
    probe = setTimeout(() => {
      const firedMs = elapsed();
      probes.push({dueMs, firedMs, driftMs: firedMs - dueMs});
      pendingProbeMs = null;
      if (firedMs < cutoffMs && dueMs < cutoffMs) {
        const steps = Math.max(1, Math.floor((firedMs - dueMs) / probeIntervalMs) + 1);
        armProbe(Math.min(cutoffMs, dueMs + steps * probeIntervalMs));
      }
    }, Math.max(1, dueMs - elapsed()));
    probe.unref?.();
  }
  monitor.enable();
  const histogramTimer = setInterval(() => snapshot(elapsed()), histogramIntervalMs);
  histogramTimer.unref?.();
  armProbe(pendingProbeMs);

  return {
    stop(atMs = now()) {
      if (stoppedMs !== undefined) return;
      stoppedMs = atMs - startedMonoMs;
      clearInterval(histogramTimer);
      clearTimeout(probe);
      monitor.disable();
      snapshot(stoppedMs);
    },
    save(dir: string, window: 'w1' | 'w2') {
      return writeDiagnosticJson(join(dir, `${window}-event-loop-delay.json`),
        {startedMonoMs, cutoffMs, stoppedMs, resolutionMs, histogramIntervalMs, probeIntervalMs,
          histograms, probes, pendingProbeMs});
    },
  };
}

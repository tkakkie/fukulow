import { resolve } from 'node:path';
import { schedule, validateSchedule } from './browser-matrix.ts';
import { config, label } from './plan.ts';

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const pairs = schedule();
    const counts = validateSchedule(pairs);
    if (process.versions.node !== config.node) throw new Error(`Node ${config.node} is required`);
    if (args.length === 1 && (args[0] === '--check' || args[0] === '--dry-run')) {
      console.log(`${label} | 40 cells (20 browser, 20 Node) | ${counts.totalNavigations} navigations (${counts.full} full, ${counts.compact} compact, ${counts.warmupNavigations} rev-5 warmups, ${counts.setupCaptures} setup) | ${counts.node} matrix sets + ${counts.preflightSets} preflight sets | 54.3–74.2 min expected, stop-launch 115 min, hard cap 120 min`);
      console.log(`${label} | Seed ${config.seed}. No Docker or browser. Setup: seed two stacks, 12 root warmups per arm, freeze 8 captures.`);
      for (const [index, { row, round, warmup, order }] of pairs.entries()) {
        console.log(`${label} | ${row.phase} round ${round + 1} ${row.id} ${warmup ? 'warmup' : 'sample'} ${order.join(' → ')}`);
        if (index === 0) console.log(`${label} | Replay preflight: direct endpoint checks and 12 sets after the opening pair.`);
      }
    } else if (args.length === 2 && args[0] === '--out' && args[1] && !args[1].startsWith('-')) {
      const { runBrowserDiagnostic } = await import('./browser-run.ts');
      await runBrowserDiagnostic(resolve(args[1]), pairs);
    } else {
      throw new Error('Usage: browser.ts --check | --dry-run | --out <new absolute output directory>');
    }
  } catch (error) {
    console.error(`${label} | ${error instanceof Error ? error.message : 'Diagnostic stopped'}`);
    process.exitCode = 1;
  }
}

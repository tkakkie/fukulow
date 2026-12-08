import type { Stack } from '../slice5/stack.ts';
import type { CommandBudget } from './bounded-exec.ts';
import { config } from './config.ts';
import type { CpuInterval } from './linux-process-cpu.ts';

export type HostStack = Pick<Stack, 'app' | 'db'> & { refillClient?: string };
export type HostSample = {
  at: number; quiet: boolean; load: number[]; hostCpus: number; loadPerCpu: number; thermal: unknown;
  dockerInfo: object; dockerPinned: boolean; foreignContainers: string[]; missingContainers: string[];
  maxForeignProcessCpu: number; totalForeignCpu: number;
  busiestForeignProcesses: { pid: number; cpu: number; command?: string }[];
  splitCpu?: CpuInterval;
  hostProblems?: string[];
};
type Capture = { capture(budget: CommandBudget): Promise<HostSample> };
export type HostStability = Capture & ({ name: 'Mac' } | {
  name: 'Ubuntu';
  capturePoint(budget: CommandBudget, where: 'start' | 'end'): Promise<{ valid: boolean }>;
  captureStart(budget: CommandBudget, accepted: HostSample | undefined): void;
  captureEnd(budget: CommandBudget, startedAt: number, split?: boolean): Promise<HostSample>;
});
export type OpenHost = (stacks: readonly HostStack[], budget: CommandBudget) => Promise<HostStability>;

export function hostProfile(platform: NodeJS.Platform) {
  if (platform === 'darwin') return { name: 'Mac', limits: config.replay.stabilization } as const;
  if (platform === 'linux') return { name: 'Ubuntu', limits: config.replay.ubuntu } as const;
  throw new Error(`Unsupported measurement platform: ${platform}`);
}

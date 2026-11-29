import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ubuntuHostProblems } from './ubuntu-host.ts';
import { workloadLabelValue, type LauncherArtifacts } from './ubuntu-options.ts';

export function launchRecordProblems(launch: LauncherArtifacts | undefined, output: string,
  read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))) {
  if (!launch) return ['missing launcher metadata'];
  const problems: string[] = [];
  try {
    const session = read(launch.sessionPath);
    const job = session.jobs?.find((row: { name: string }) => row.name === launch.job);
    if (session.id !== launch.session || session.outcome !== 'done' || session.hostBusy !== 'released' ||
      session.jobs?.length !== 1 || job?.exit !== 0 || job.out !== resolve(output) || job.thermalSampleSeconds !== 5 ||
      job.workloadLabel !== workloadLabelValue || !job.confirmations?.airflow?.quote)
      problems.push('launcher session did not complete under the registered settings');
  } catch { problems.push('launcher session record is unavailable'); }
  try {
    const clock = read(launch.clockEvents);
    if (clock.launchSession !== launch.session || clock.ok !== true || clock.unparsed !== 0 ||
      typeof clock.cursor !== 'string' || !clock.cursor || !Array.isArray(clock.events) || clock.events.length)
      problems.push('launcher clock events found or unreadable');
  } catch { problems.push('launcher clock record is unavailable'); }
  try {
    const host = read(launch.hostAfter);
    if (host.launchSession !== launch.session || ubuntuHostProblems(host).length) problems.push('launcher post-run host conditions differ');
  } catch { problems.push('launcher post-run host record is unavailable'); }
  return problems;
}

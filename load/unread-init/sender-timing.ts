import type { Session } from './database.ts';
import { documents } from './plans.ts';
import { begin } from './sql.ts';

export const clockStart = `SELECT clock_timestamp() AS started \\gset`;
export const clockEnd = `SELECT json_build_object('latency_ms',extract(epoch FROM clock_timestamp()-:'started'::timestamptz)*1000);`;
export const timedSender = (statement: string, transaction = begin) => `${clockStart}\n${transaction}${statement} COMMIT;\n${clockEnd}`;

export const senderBaselineMethod = 'In a disposable clone, one untimed sender transaction commits in the same session before the timed uncontended sender commit.';

export async function warmSenderBaseline(session: Session, statement: string): Promise<number> {
  await session.query(`${begin}${statement.replaceAll('sender-probe', 'warmup-probe')} COMMIT;`);
  const output = documents(await session.query(timedSender(statement)));
  return (output.at(-1) as { latency_ms: number }).latency_ms;
}

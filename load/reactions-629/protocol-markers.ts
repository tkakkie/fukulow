import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { protocolMarker } from './protocol-log.ts';

export async function withProtocolMarkers<T>(psqlArgs: string[], id: string,
  run: (mark: (ordinal: number) => Promise<void>) => Promise<T>) {
  const child = spawn('docker', psqlArgs, { stdio: ['pipe', 'pipe', 'ignore'] });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = output[Symbol.asyncIterator]();
  child.on('error', () => output.close());
  child.stdin.on('error', () => output.close());
  try {
    return await run(async ordinal => {
      const sql = protocolMarker(id, ordinal);
      const timeout = setTimeout(() => output.close(), 10000);
      try {
        child.stdin.write(sql + '\n');
        const response = await lines.next();
        if (response.value !== sql.slice(8, -2)) throw new Error('Missing PostgreSQL protocol log marker');
      } finally {
        clearTimeout(timeout);
      }
    });
  } finally {
    output.close();
    child.stdin.end();
    child.kill();
  }
}

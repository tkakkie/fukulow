import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { sqlState } from '../harness-core/postgres.ts';

// Keeping the client connected keeps Docker and psql startup out of the sample deadline.
export class SqlSession {
  private child;
  private marker = randomUUID();
  private pending?: { lines: string[]; finish: (state: string, rowCount?: string) => void };
  private closed = false;
  private stderr = '';

  constructor(args: string[], env: NodeJS.ProcessEnv) {
    this.child = spawn('docker', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.setEncoding('utf8').on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-8192); });
    this.child.stdin.on('error', () => this.stop());
    this.child.on('error', () => this.stop());
    this.child.on('close', () => this.stop());
    createInterface({ input: this.child.stdout }).on('line', line => {
      if (line.startsWith(this.marker + ' ')) {
        const [, state, rowCount] = line.split(' ');
        this.pending?.finish(state, rowCount);
      } else this.pending?.lines.push(line);
    });
  }

  query(sql: string, missingOnTimeout = false, output: 'rows' | 'rowCount' = 'rows'): Promise<string | null> {
    if (this.closed && missingOnTimeout) return Promise.resolve(null);
    if (this.closed || this.pending) throw new Error('SQL session closed or already busy');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(), missingOnTimeout ? 2000 : 120_000);
      this.pending = {
        lines: [],
        finish: (state, rowCount) => {
          clearTimeout(timer);
          const result = this.pending?.lines.join('\n') ?? '';
          this.pending = undefined;
          if (state === '00000') resolve(output === 'rowCount' ? rowCount ?? null : result);
          else if (missingOnTimeout && (state === '57014' || state === 'closed')) resolve(null);
          else reject(new Error(`PostgreSQL query failed (${sqlState(this.stderr) ?? state})`));
        },
      };
      this.child.stdin.write(`\\set ON_ERROR_STOP ${missingOnTimeout ? 'off' : 'on'}\n${sql}\n\\echo ${this.marker} :SQLSTATE :ROW_COUNT\n`);
    });
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this.pending?.finish('closed');
    this.child.stdin.end();
    this.child.kill();
  }
}

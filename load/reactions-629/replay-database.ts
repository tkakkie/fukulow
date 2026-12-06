import { command, docker, type Stack } from '../slice5/stack.ts';

type Container = {
  Id: string;
  State: { Running: boolean };
  Config: { Env: string[] };
  NetworkSettings: { Networks: Record<string, { NetworkID: string; Aliases: string[] | null }> };
};

const inspect = (id: string): Container => JSON.parse(docker('container', 'inspect', '--format', '{{json .}}', id));

// Resolve the observer through the arm's disposable Compose network and PostgreSQL socket.
export function replayDatabase(
  stack: Pick<Stack, 'app' | 'db' | 'network'>, observer: string, refill: string, purger: string,
  readContainer = inspect,
) {
  const app = readContainer(stack.app);
  const db = readContainer(stack.db);
  const appNetwork = app.NetworkSettings.Networks[stack.network];
  const dbNetwork = db.NetworkSettings.Networks[stack.network];
  const databaseEnv = app.Config.Env.filter(value => value.startsWith('DATABASE_URL='));
  const url = URL.parse(databaseEnv[0]?.slice('DATABASE_URL='.length) ?? '');
  if (!app.State.Running || !db.State.Running || !appNetwork?.NetworkID ||
      appNetwork.NetworkID !== dbNetwork?.NetworkID || !dbNetwork.Aliases?.includes('db') ||
      databaseEnv.length !== 1 || url?.protocol !== 'postgres:' || url.hostname !== 'db' ||
      (url.port && url.port !== '5432') || url.search || url.hash || !/^\/[a-z_][a-z0-9_]*$/.test(url.pathname) ||
      !/^[a-z_][a-z0-9_]*$/.test(url.username) || !/^[a-z_][a-z0-9_]*$/.test(observer)) {
    throw new Error('Cannot identify the pinned arm database on its Compose network');
  }
  const name = url.pathname.slice(1);
  const psqlArgs = ['exec', '-i', db.Id, 'psql', '-XqAt', '-w',
    '-v', 'ON_ERROR_STOP=1', '-h', '/var/run/postgresql', '-U', observer, '-d', name];
  return {
    name, psqlArgs,
    app: app.Id,
    db: db.Id,
    roles: { api: url.username, purger, refill },
    sql: (query: string) => command('docker', psqlArgs, query),
  };
}

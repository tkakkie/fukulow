export const label = 'DIAGNOSTIC / NOT EVIDENCE';
export const config = {
  node: '26.13.1',
  rehearsal: '30acf3cb803a602b3001a9799aeb3bd1cab6ecff',
  seed: 2816065573,
  warmups: 20,
  samples: 50,
  dbSamples: 50,
  bytesPerSecond: 200_000,
  seedHash: 'c1c876a0fb477987d34c6d57f7d42b950f542b45309c1122303b42cea8b96c70',
  foreignHash: '1b56223858161ae1465b5b75786b784315717ae9aba7a3e54c7c6559ab1344ab',
  postgres: 'postgres:18.7@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328',
  caddy: 'caddy:2.11.9@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b',
  timingImage: {
    tag: 'fukulow-1367:timing',
    source: '8401ff73e0a559db833f4406ee2207c00c722793',
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  },
  images: {
    A: {
      tag: 'fukulow-1173:A',
      source: 'd1b834cf3cc552077483ace8cfd5ec2d60dc5b77',
      digest: 'sha256:0441d9a60c5d7cd26f0a42294bd70c5a3f63eb418fd4ed10aa0201b2a987befe',
    },
    Aprime: {
      tag: 'fukulow-1367:Aprime',
      source: '0c8ff3b7ea3af0ea9ed866cb732e14f5fca23160',
      digest: 'sha256:1d7a498b635d56561ee85c62bd5b566a3618ebe778bcb6617c4cdfdc5ea71c80',
    },
  },
} as const;

export const arms = ['A', 'Aprime'] as const;
export const routes = ['root', 'channel'] as const;
export const targets = ['direct', 'caddy'] as const;
export const org = '00000000-0000-4000-8000-00000000000a';
export const channel = '386df2c5-c664-ee3d-2a08-b1c9f0a0275c';
export const member = 'm2@a.invalid';
export type Arm = typeof arms[number];
export type Route = typeof routes[number];
export type Target = typeof targets[number];
export type Endpoint = 'me' | 'startup' | 'L' | 'T';

export const endpoints = (arm: Arm): readonly Endpoint[] =>
  arm === 'A' ? ['me', 'startup'] : ['me', 'L', 'T'];

export function requestPath(route: Route, endpoint: Endpoint) {
  const base = `/api/v1/orgs/${org}`;
  const hint = route === 'channel' ? `?channel_id=${channel}` : '';
  switch (endpoint) {
    case 'me': return `${base}/me`;
    case 'startup': return `${base}/startup${hint}`;
    case 'L': return `${base}/startup?timeline=false`;
    case 'T': return `${base}/initial-timeline${hint}`;
  }
}

export type Replay = {
  arm: Arm;
  route: Route;
  target: Target;
  mode: Endpoint | 'serial' | 'parallel';
  drain: 'fast' | 'paced';
};

export type TimingReplay = Replay & { timing: 'on' | 'off' };

export const timingEndpoints = {
  A: ['startup'],
  Aprime: ['L', 'T'],
} as const satisfies Record<Arm, readonly Endpoint[]>;

export function replayEndpoints(row: Replay | TimingReplay): readonly Endpoint[] {
  if (row.mode !== 'serial' && row.mode !== 'parallel') return [row.mode];
  return 'timing' in row ? timingEndpoints[row.arm] : endpoints(row.arm);
}

export function timingPlan(): TimingReplay[] {
  const main = plan('fast').filter(({ arm, mode }) =>
    mode !== 'me' && (arm === 'Aprime' || mode === 'startup'));
  return [
    ...main.map((row) => ({ ...row, timing: 'on' as const })),
    ...main.filter(({ target, mode }) => mode !== 'serial' && (mode !== 'parallel' || target === 'caddy'))
      .map((row) => ({ ...row, timing: 'off' as const })),
  ];
}

export function plan(drain: Replay['drain']): Replay[] {
  return arms.flatMap((arm) => routes.flatMap((route) => targets.flatMap((target) => {
    const modes = [...endpoints(arm), 'parallel'] as Replay['mode'][];
    if (drain === 'fast') modes.push('serial');
    return modes.map((mode) => ({ arm, route, target, mode, drain }));
  })));
}

export function shuffler(seed: number) {
  return <T>(items: readonly T[]): T[] => {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = Math.floor((seed / 2 ** 32) * (i + 1));
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  };
}

export function rehearsalCell(route: Route, drain: Replay['drain']) {
  // Rev-5 summary.json, A′ F0 proxyUpstreamMs (nearest-rank p50).
  return ({
    root: {
      fast: { a: 10.319580078125, aprime: 13.126220703125 },
      paced: { a: 19.8662109375, aprime: 23.320068359375 },
    },
    channel: {
      fast: { a: 9.989013671875, aprime: 19.592529296875 },
      paced: { a: 19.91748046875, aprime: 26.919921875 },
    },
  })[route][drain];
}

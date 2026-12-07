export type Risk = 'SAFE' | 'AT RISK' | 'OUT';

export function risk(cold: number[], warm: number[], timedOut: boolean): Risk {
  if (timedOut || cold.some(ms => ms >= 2000)) return 'OUT';
  if (cold.some(ms => ms >= 1600) || warm.some(ms => ms >= 1000)) return 'AT RISK';
  return 'SAFE';
}

export const marginal = (v1: number, vf: number) => ({ms: v1 - vf, material: v1 - vf >= Math.max(100, 0.1 * vf)});

export function attribution(shares: Record<string, number>) {
  return Object.entries(shares).filter(([, share]) => share >= 0.25)
    .map(([component, share]) => ({component, share, dominant: share >= 0.4}));
}

export function earliest(levels: {level: number; risk: Risk}[]) {
  const first = (risk: Risk) => levels.filter(level => level.risk === risk).sort((a, b) => a.level - b.level)[0]?.level ?? 'none';
  return {atRisk: first('AT RISK'), out: first('OUT')};
}

export function linearFit(data: {x: number; y: number}[]) {
  const n = data.length;
  if (n < 2) return null;
  const mx = data.reduce((sum, p) => sum + p.x, 0) / n;
  const my = data.reduce((sum, p) => sum + p.y, 0) / n;
  const xx = data.reduce((sum, p) => sum + (p.x - mx) ** 2, 0);
  const yy = data.reduce((sum, p) => sum + (p.y - my) ** 2, 0);
  const xy = data.reduce((sum, p) => sum + (p.x - mx) * (p.y - my), 0);
  if (!xx || !yy) return null;
  const slope = xy / xx;
  return {n, slope, intercept: my - slope * mx, rSquared: xy ** 2 / (xx * yy)};
}

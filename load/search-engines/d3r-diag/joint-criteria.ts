export const samples = {
  P: {cold: 1, warm: 3, quartetWarmOff: 3, guardMs: 2_000},
  T: {coldOn: 1, warmOn: 1, warmOff: 3, guardMs: 60_000},
} as const;

export const productionPerCycle = samples.P.cold + samples.P.warm;
export const criteria = {
  validity: {coldReadMedianFraction: 0.5, visibilityDriftPoints: 0.1},
  a2: {winner: 'api', driving: 4_704, probes: 2_490, visits: 21},
  a4: {cases: 66, pages: 5},
  risk: {coldOutMs: samples.P.guardMs, coldAtRiskMs: 1_600, warmAtRiskMs: 1_000},
  d1: {percent: 10, floorMs: {warm: 5, cold: 50}},
  d3: {percentOfV1: 110, slackMs: {warm: 2, cold: 20}},
  d4: {percent: 50, queries: ['T2a', 'T2b']},
} as const;

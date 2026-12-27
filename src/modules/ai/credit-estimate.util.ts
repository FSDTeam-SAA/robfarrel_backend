import { creditsForTokens } from './credit-burn.util';

export interface CreditEstimate {
  low: number;
  high: number;
  average: number;
  /** Past runs it is based on; 0 means a default range */
  sampleSize: number;
  /** Balance a user needs to start such a run */
  required: number;
}

/** Fewer past runs than this say too little about the next one. */
export const MIN_SAMPLES = 3;
/** Newest finished runs an estimate looks at, so a prompt or model change shows up quickly. */
export const SAMPLE_LIMIT = 20;

/** Used until there is enough history. Credits at 1000 tokens each. */
export const DEFAULT_RANGES = {
  analysis_run: [15, 25],
  visualize: [4, 8],
  fit_score: [1, 3],
  cost: [2, 3],
} as const;
export type EstimatedModule = keyof typeof DEFAULT_RANGES;

const percentile = (sorted: number[], share: number) =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * share)))];

/** The usual range (10th to 90th percentile) of what recent runs of a module cost. */
export function estimateCredits(
  module: EstimatedModule,
  tokenCounts: number[],
  tokensPerCredit: number,
  minCredits: number,
): CreditEstimate {
  if (tokenCounts.length < MIN_SAMPLES) {
    const [low, high] = DEFAULT_RANGES[module];
    return { low, high, average: Math.round((low + high) / 2), sampleSize: 0, required: minCredits };
  }
  const credits = tokenCounts
    .map((tokens) => creditsForTokens(tokens, tokensPerCredit))
    .sort((a, b) => a - b);
  const low = percentile(credits, 0.1);
  return {
    low,
    high: percentile(credits, 0.9),
    average: Math.round(credits.reduce((sum, value) => sum + value, 0) / credits.length),
    sampleSize: credits.length,
    // The low end: nobody who could pay for the run is turned away.
    required: Math.max(minCredits, low),
  };
}

export const addEstimates = (a: CreditEstimate, b: CreditEstimate): CreditEstimate => ({
  low: a.low + b.low,
  high: a.high + b.high,
  average: a.average + b.average,
  sampleSize: Math.min(a.sampleSize, b.sampleSize),
  required: a.required + b.required,
});

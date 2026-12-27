import { addEstimates, estimateCredits } from './credit-estimate.util';

describe('estimateCredits', () => {
  it('uses a default range and only the minimum balance until there is history', () => {
    expect(estimateCredits('analysis_run', [20_000, 18_000], 1000, 1)).toEqual({
      low: 15,
      high: 25,
      average: 20,
      sampleSize: 0,
      required: 1,
    });
  });

  it('ignores the odd run at either end', () => {
    const tokens = [900, ...Array.from({ length: 18 }, (_, i) => 15_000 + i * 500), 90_000];
    const estimate = estimateCredits('analysis_run', tokens, 1000, 1);
    expect(estimate.low).toBeGreaterThanOrEqual(15);
    expect(estimate.high).toBeLessThanOrEqual(24);
    expect(estimate).toMatchObject({ sampleSize: 20, required: estimate.low });
  });

  it('follows the credit rate', () => {
    expect(estimateCredits('visualize', [4000, 4000, 4000], 500, 1)).toMatchObject({ low: 8, high: 8 });
  });

  it('adds the parts of a job made of two runs', () => {
    const part = { low: 1, high: 3, average: 2, sampleSize: 0, required: 1 };
    expect(addEstimates(part, part)).toEqual({ low: 2, high: 6, average: 4, sampleSize: 0, required: 2 });
  });
});

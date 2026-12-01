import { describe, expect, it } from 'vitest';
import { etaRangeLabel, trainingEtaRange } from './eta';

// Measured NoobAI/SDXL Kohya runs: steps -> actual minutes.
const MEASURED: [number, number][] = [
  [2000, 80],
  [245, 21],
  [123, 17],
];

describe('trainingEtaRange', () => {
  it.each(MEASURED)(
    'Kohya SDXL at %i steps brackets the measured %i min within 2x',
    (steps, actual) => {
      const r = trainingEtaRange('kohya', 'sdxl', steps);
      expect(r.calibrated).toBe(true);
      expect(r.low).toBeLessThanOrEqual(actual);
      expect(r.high).toBeGreaterThanOrEqual(actual);
      expect(r.high).toBeLessThanOrEqual(actual * 2);
      expect(r.low).toBeGreaterThanOrEqual(actual / 2);
    }
  );

  it('other engines keep the old 18 min per 2,000 steps as the centre, with a wide band, flagged estimate', () => {
    const r = trainingEtaRange('ai-toolkit', 'sdxl', 2000);
    expect(r).toEqual({ low: 9, high: 45, calibrated: false });
    expect(etaRangeLabel([r])).toBe('~9–45 min (estimate)');
  });

  it('labels parallel runs by the slowest', () => {
    const a = trainingEtaRange('kohya', 'sdxl', 245);
    const b = trainingEtaRange('kohya', 'sdxl', 123);
    expect(etaRangeLabel([a, b])).toBe(`~${a.low}–${a.high} min`);
  });
});

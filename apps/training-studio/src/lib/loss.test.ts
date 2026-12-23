import { describe, expect, it } from 'vitest';
import {
  chartPoints,
  clippedRange,
  epochEnds,
  epochMeans,
  formatLoss,
  LEARNING_RATE,
  lossCsv,
  metricKeys,
  metricSeries,
  recordReadings,
  smoothingAlpha,
  zeroPhaseEma,
  type Reading,
} from './loss';

function readingsOf(
  ...rows: [step: number, epoch: number, losses: Record<string, number>, lr?: number][]
) {
  const readings = new Map<number, Reading>();
  for (const [step, epoch, losses, lr = null] of rows) {
    recordReadings(readings, epoch, [{ step, losses, lr }]);
  }
  return [...readings].sort((a, b) => a[0] - b[0]);
}

describe('recordReadings', () => {
  it('merges repeat reports of a step, keeping its earliest checkpoint', () => {
    const readings = new Map<number, Reading>();
    recordReadings(readings, 2, [{ step: 10, losses: { loss: 0.3 }, lr: 1e-4 }]);
    recordReadings(readings, 3, [{ step: 10, losses: { loss: 0.2, fft_loss: 0.1 }, lr: null }]);
    expect(readings.get(10)).toEqual({ epoch: 2, losses: { loss: 0.2, fft_loss: 0.1 }, lr: 1e-4 });
  });

  it('corrects checkpoint markers when replayed logs arrive before the original trace', () => {
    const readings = new Map<number, Reading>();
    recordReadings(readings, 2, [
      { step: 10, losses: { loss: 0.3 }, lr: 1e-4 },
      { step: 20, losses: { loss: 0.1 }, lr: 5e-5 },
    ]);
    recordReadings(readings, 1, [{ step: 10, losses: { loss: 0.3 }, lr: 1e-4 }]);
    const sorted = [...readings.entries()];
    expect(epochEnds(metricSeries(sorted, 'loss', false), [1, 2])).toEqual([
      { epoch: 1, step: 10 },
      { epoch: 2, step: 20 },
    ]);
    expect(epochMeans(sorted, 'loss', [1, 2])).toEqual([
      { epoch: 1, mean: 0.3 },
      { epoch: 2, mean: 0.1 },
    ]);
  });
});

describe('metricKeys', () => {
  it('puts `loss` first, other losses by name, and the learning rate last', () => {
    const sorted = readingsOf([1, 1, { fft_loss: 0.1, loss: 0.2, aux: 0.3 }, 1e-4]);
    expect(metricKeys(sorted)).toEqual(['loss', 'aux', 'fft_loss', LEARNING_RATE]);
  });

  it('offers no learning rate when none was reported', () => {
    expect(metricKeys(readingsOf([1, 1, { loss: 0.2 }]))).toEqual(['loss']);
  });
});

describe('metricSeries', () => {
  it('extracts one metric in step order and drops non-positive values for a log axis', () => {
    const sorted = readingsOf([3, 1, { loss: 0.3 }], [1, 1, { loss: 0 }], [2, 1, { other: 1 }]);
    expect(metricSeries(sorted, 'loss', false)).toEqual({
      xs: [1, 3],
      ys: [0, 0.3],
      epochs: [1, 1],
    });
    expect(metricSeries(sorted, 'loss', true)).toEqual({ xs: [3], ys: [0.3], epochs: [1] });
  });
});

describe('epochEnds / epochMeans', () => {
  const sorted = readingsOf(
    [1, 1, { loss: 0.4 }],
    [2, 1, { loss: 0.2 }],
    [3, 2, { loss: 0.1 }],
    [4, 4, { loss: 0.05 }]
  );

  it('marks the last step of each finished checkpoint only', () => {
    expect(epochEnds(metricSeries(sorted, 'loss', false), [1, 2, 3])).toEqual([
      { epoch: 1, step: 2 },
      { epoch: 2, step: 3 },
    ]);
  });

  it('averages each finished checkpoint and keeps one with no readings as null', () => {
    expect(epochMeans(sorted, 'loss', [3, 1, 2])).toEqual([
      { epoch: 1, mean: expect.closeTo(0.3) },
      { epoch: 2, mean: 0.1 },
      { epoch: 3, mean: null },
    ]);
  });
});

describe('chartPoints', () => {
  it('breaks the line where a checkpoint is missing', () => {
    const series = { xs: [1, 2, 10], ys: [0.3, 0.2, 0.1], epochs: [1, 2, 4] };
    expect(chartPoints(series, series.ys)).toEqual([
      { x: 1, y: 0.3 },
      { x: 2, y: 0.2 },
      { x: 6, y: NaN },
      { x: 10, y: 0.1 },
    ]);
  });
});

describe('smoothingAlpha', () => {
  it('maps the slider onto ai-toolkit’s alpha range', () => {
    expect(smoothingAlpha(0)).toBe(1);
    expect(smoothingAlpha(100)).toBeCloseTo(0.02);
    expect(smoothingAlpha(-5)).toBe(1);
  });
});

describe('zeroPhaseEma', () => {
  it('passes the series through unsmoothed at alpha 1', () => {
    expect(zeroPhaseEma([3, 1, 2], 1)).toEqual([3, 1, 2]);
  });

  it('holds a constant series', () => {
    for (const v of zeroPhaseEma([0.2, 0.2, 0.2, 0.2], 0.1)) expect(v).toBeCloseTo(0.2);
  });

  it('flattens alternating noise to its mean', () => {
    const noisy = Array.from({ length: 200 }, (_, i) => (i % 2 ? 1 : 0));
    const smooth = zeroPhaseEma(noisy, 0.05);
    for (const v of smooth.slice(50, 150)) expect(v).toBeCloseTo(0.5, 1);
  });

  it('does not lag a ramp in the middle of the run', () => {
    const ramp = Array.from({ length: 101 }, (_, i) => i);
    // A one-way EMA at this alpha sits ~9 steps behind the ramp.
    expect(zeroPhaseEma(ramp, 0.1)[50]).toBeCloseTo(50, 0);
  });

  it('returns nothing for nothing', () => {
    expect(zeroPhaseEma([], 0.5)).toEqual([]);
  });
});

describe('clippedRange', () => {
  it('drops a spike so it cannot flatten the rest of the curve', () => {
    const values = [...Array.from({ length: 99 }, (_, i) => 0.1 + i / 1000), 50];
    const range = clippedRange(values);
    expect(range).not.toBeNull();
    expect(range!.max).toBeLessThan(1);
    expect(range!.min).toBeGreaterThanOrEqual(0.1);
  });

  it('declines to clip too little data', () => {
    expect(clippedRange([1, 2, 3])).toBeNull();
  });
});

describe('formatLoss', () => {
  it('reads small losses without long zero runs', () => {
    expect(formatLoss(0.08421)).toBe('0.08421');
    expect(formatLoss(0.00001)).toBe('1.00e-5');
    expect(formatLoss(12.34567)).toBe('12.346');
    expect(formatLoss(0)).toBe('0');
  });
});

describe('lossCsv', () => {
  const step = (step: number, loss: number, lr?: number) =>
    JSON.stringify({ type: 'step', step, maxSteps: 100, loss, lr });

  it('writes one row per step in step order, with its checkpoint and every logged metric', () => {
    const csv = lossCsv([
      { epoch: 2, lines: [step(11, 0.2, 1e-4), 'saving checkpoint'] },
      {
        epoch: 1,
        lines: [
          step(1, 0.5, 1e-4),
          'job: 2%|2| 5/250 [00:02<01:40, 2.4it/s, lr: 1.0e-04 loss: 3.000e-01 fft_loss: 2.500e-02]',
        ],
      },
    ]);
    expect(csv).toBe(
      [
        'step,epoch,loss,fft_loss,lr',
        '1,1,0.5,,0.0001',
        '5,1,0.3,0.025,0.0001',
        '11,2,0.2,,0.0001',
        '',
      ].join('\n')
    );
  });

  it('is empty when the run logged no loss', () => {
    expect(lossCsv([{ epoch: 1, lines: ['loading model'] }])).toBe('');
  });
});

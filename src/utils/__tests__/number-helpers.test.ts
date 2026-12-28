import { describe, expect, it } from 'vitest';
import {
  abbreviateNumber,
  formatByteLimit,
  formatBytes,
  formatKByteLimit,
  formatKBytes,
} from '~/utils/number-helpers';

describe('abbreviateNumber', () => {
  it('floors at the requested precision instead of at whole units', () => {
    expect(abbreviateNumber(10_600_000, { floor: true, decimals: 1 })).toBe('10.6m');
    expect(abbreviateNumber(10_699_999, { floor: true, decimals: 1 })).toBe('10.6m');
  });

  it('still floors to whole units when no decimals are requested', () => {
    expect(abbreviateNumber(10_600_000, { floor: true })).toBe('10m');
  });

  it('floors from the undivided value, so no tick is lost to float error', () => {
    expect(abbreviateNumber(1130, { floor: true, decimals: 2 })).toBe('1.13k');
    expect(abbreviateNumber(1_130_000, { floor: true, decimals: 2 })).toBe('1.13m');
  });

  it('never reads higher than the true value, in either direction', () => {
    expect(abbreviateNumber(10_990_000, { floor: true, decimals: 1 })).toBe('10.9m');
    // Floored toward negative infinity: a debt must not render as less debt.
    expect(abbreviateNumber(-10_690_000, { floor: true, decimals: 1 })).toBe('-10.7m');
  });

  it('leaves the rounding path alone', () => {
    expect(abbreviateNumber(10_690_000)).toBe('10.7m');
    expect(abbreviateNumber(-10_690_000)).toBe('-10.7m');
  });
});

describe('formatBytes', () => {
  it('shows a file size in decimal units, matching its byte count', () => {
    expect(formatBytes(6_938_040_320)).toBe('6.94 GB');
    expect(formatBytes(1_500_000)).toBe('1.5 MB');
  });

  it('reads a stored sizeKB (bytes / 1024) back as the same decimal size', () => {
    expect(formatKBytes(6_938_040_320 / 1024)).toBe('6.94 GB');
  });
});

describe('formatByteLimit', () => {
  it('shows a limit written in 1024 units as the round number it was written as', () => {
    expect(formatByteLimit(50 * 1024 ** 2)).toBe('50 MB');
    expect(formatByteLimit(2 * 1024 ** 3)).toBe('2 GB');
    expect(formatKByteLimit(10 * 1024 ** 2)).toBe('10 GB');
  });
});

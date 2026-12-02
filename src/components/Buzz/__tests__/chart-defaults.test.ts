import { describe, expect, it } from 'vitest';
import { abbreviateValue } from '~/components/Buzz/chart-defaults';

describe('abbreviateValue', () => {
  it.each([
    [0, ''],
    [950, '950'],
    [1_500, '1.5K'],
    [3_000, '3K'],
    [2_500_000, '2.5M'],
    [7_000_000, '7M'],
    // A negative tick abbreviates on its magnitude, as a positive one does.
    [-950, '-950'],
    [-1_500, '-1.5K'],
    [-3_000, '-3K'],
    [-2_500_000, '-2.5M'],
    ['-7000000', '-7M'],
  ])('%s -> %s', (value, expected) => {
    expect(abbreviateValue(value)).toBe(expected);
  });
});

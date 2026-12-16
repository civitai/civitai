import { describe, expect, test } from 'vitest';
import {
  createBuzzDistributionGradient,
  getBuzzDistributionEdgeColors,
  getBuzzTypeDistribution,
} from '~/utils/buzz';

const distribution = (balances: Record<string, number>) =>
  getBuzzTypeDistribution({
    accounts: Object.entries(balances).map(([type, balance]) => ({ type, balance })) as never,
    buzzAmount: Object.values(balances).reduce((a, b) => a + b, 0),
  });

describe('getBuzzDistributionEdgeColors', () => {
  test('no balance has no edges', () => {
    expect(getBuzzDistributionEdgeColors(distribution({ yellow: 0, blue: 0 }))).toBeUndefined();
    expect(getBuzzDistributionEdgeColors(undefined)).toBeUndefined();
  });

  test('one account: both edges are its colour, which is what the gradient is', () => {
    const d = distribution({ yellow: 500, blue: 0 });
    const edges = getBuzzDistributionEdgeColors(d)!;

    expect(edges.top).toBe(edges.bottom);
    expect(createBuzzDistributionGradient({ typeDistribution: d, direction: 'bottom' })).toBe(
      edges.top
    );
  });

  test('several accounts: the edges are the first and last stop of the gradient, skipping empty ones', () => {
    const d = distribution({ green: 100, yellow: 0, blue: 300 });
    const edges = getBuzzDistributionEdgeColors(d)!;
    const gradient = createBuzzDistributionGradient({ typeDistribution: d, direction: 'bottom' })!;

    expect(edges.top).not.toBe(edges.bottom);
    expect(gradient.startsWith(`linear-gradient(to bottom, ${edges.top} 0%`)).toBe(true);
    expect(gradient.endsWith(`${edges.bottom} 100%)`)).toBe(true);
  });
});

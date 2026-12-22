import { describe, expect, it } from 'vitest';
import {
  getChainForNetworkWithFallback,
  getKnownNetworkDisplayName,
  getNetworkDisplayName,
} from '~/server/common/chain-config';

describe('network display names', () => {
  it('names Nano under both codes NowPayments uses for it', () => {
    expect(getKnownNetworkDisplayName('nano')).toBe('Nano');
    expect(getKnownNetworkDisplayName('XNO')).toBe('Nano');
    expect(getNetworkDisplayName('nano')).toBe('Nano');
  });

  it('gives an enabled network without a chain config its display name', () => {
    expect(getChainForNetworkWithFallback('nano').displayName).toBe('Nano');
  });

  it('falls back to the upper-cased code for a network it does not know', () => {
    expect(getKnownNetworkDisplayName('foocoin')).toBeUndefined();
    expect(getNetworkDisplayName('foocoin')).toBe('FOOCOIN');
  });
});

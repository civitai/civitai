import type { ReactNode } from 'react';
import { isValidElement } from 'react';
import { describe, expect, it } from 'vitest';
import { getPlanDetails } from '~/components/Subscriptions/getPlanDetails';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

const textOf = (node: ReactNode): string => {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
};

const vaultLine = (vaultSizeKb: number, features: FeatureAccess) =>
  getPlanDetails({ name: 'Gold Tier', metadata: { tier: 'gold', vaultSizeKb } as never }, features)
    .benefits.map((b) => textOf(b?.content).replace(/\s+/g, ' ').trim())
    .find((t) => t.startsWith('Civitai Vault'));

describe('getPlanDetails vault line', () => {
  it('lists the vault storage to a signed-out visitor, whose vault flag is off', () => {
    expect(vaultLine(10 * 1024 ** 2, { vault: false } as FeatureAccess)).toBe(
      'Civitai Vault: 10 GB of model storage'
    );
  });

  it('says a plan without vault storage does not include it', () => {
    expect(vaultLine(0, { vault: true } as FeatureAccess)).toBe('Civitai Vault: not included');
  });
});

/**
 * The header's support button sits on every page. A looping animation on it keeps an idle tab
 * repainting for as long as it is open, so every animation it runs must end.
 */
import '@mantine/core/styles.css';
import { describe, expect, test } from 'vitest';
import { cdp } from 'vitest/browser';
import { IconDiamond } from '@tabler/icons-react';
import { renderWithProviders, nextLayout } from '../../../test/geometry-setup';
import { SupportButtonPolymorphic } from '~/components/SupportButton/SupportButton';

const variants = ['primary', 'gift', 'heart', 'sparkle', 'royal', 'premium'] as const;
// The variants drawn with a glow and a bouncing icon.
const animated = new Set<(typeof variants)[number]>(['gift', 'sparkle', 'royal', 'premium']);

describe('SupportButton animations', () => {
  test.each(variants)('the %s variant runs no animation forever', async (variant) => {
    const { container } = await renderWithProviders(
      <SupportButtonPolymorphic classVariant={variant} icon={IconDiamond}>
        Pro
      </SupportButtonPolymorphic>
    );
    await nextLayout();
    const button = container.querySelector('button')!;
    const animations = button.getAnimations({ subtree: true });

    if (animated.has(variant)) expect(animations.length).toBeGreaterThan(0);
    expect(
      animations.map((animation) => animation.effect?.getTiming().iterations),
      'iterations of each animation'
    ).not.toContain(Infinity);
  });

  test.each([...animated])(
    'the %s variant does not animate with reduced motion',
    async (variant) => {
      await cdp().send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      try {
        const { container } = await renderWithProviders(
          <SupportButtonPolymorphic classVariant={variant} icon={IconDiamond}>
            Pro
          </SupportButtonPolymorphic>
        );
        await nextLayout();
        expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
        expect(container.querySelector('button')!.getAnimations({ subtree: true })).toEqual([]);
      } finally {
        await cdp().send('Emulation.setEmulatedMedia', { features: [] });
      }
    }
  );
});

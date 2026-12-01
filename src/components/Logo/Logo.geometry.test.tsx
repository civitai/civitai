/**
 * The logo sits in the header on every page. A holiday animation that loops, or that moves the
 * decoration with top/right, keeps an idle tab repainting for as long as it is open.
 */
import '@mantine/core/styles.css';
import { describe, expect, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { renderWithProviders, nextLayout } from '../../../test/geometry-setup';
import { getHoliday, Logo, LogoVariant } from '~/components/Logo/Logo';

// The Twitch badge beside the logo asks tRPC whether the stream is live.
vi.mock('~/hooks/useIsLive', () => ({ useIsLive: () => false }));

const holidays = ['christmas', 'halloween'] as const;
// 390 falls under the logo's phone container query, where the decorations peek out on a loop.
const widths = [1440, 390] as const;
const cases = holidays.flatMap((holiday) => widths.map((width) => [holiday, width] as const));

async function renderLogo(holiday: (typeof holidays)[number], width: number) {
  const { container } = await renderWithProviders(
    <div style={{ containerType: 'inline-size', width }}>
      <LogoVariant holiday={holiday} />
    </div>
  );
  await nextLayout();
  return container;
}

const animationsOf = (root: Element) => root.getAnimations({ subtree: true }) as CSSAnimation[];

describe('Logo holiday animations', () => {
  test.each(cases)('the %s logo at %ipx runs no animation forever', async (holiday, width) => {
    const animations = animationsOf(await renderLogo(holiday, width));

    expect(animations.length).toBeGreaterThan(0);
    expect(
      animations.map((a) => `${a.animationName}: ${a.effect?.getTiming().iterations}`),
      'iterations of each animation'
    ).not.toContainEqual(expect.stringMatching(/Infinity$/));
  });

  test.each(holidays)(
    'the %s logo peeks out on phones without moving top or right',
    async (holiday) => {
      const peeks = animationsOf(await renderLogo(holiday, 390)).filter((a) =>
        /peekOut/.test(a.animationName)
      );

      expect(peeks.length, 'the phone peek animation is running').toBe(1);
      const animated = peeks[0].effect!.getKeyframes().flatMap((frame) => Object.keys(frame));
      expect(animated).not.toContain('top');
      expect(animated).not.toContain('right');
    }
  );

  test.each(cases)(
    'the %s logo at %ipx does not animate with reduced motion',
    async (holiday, width) => {
      await cdp().send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      try {
        const root = await renderLogo(holiday, width);
        expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
        expect(animationsOf(root)).toEqual([]);
      } finally {
        await cdp().send('Emulation.setEmulatedMedia', { features: [] });
      }
    }
  );

  test("Logo renders today's holiday variant", async () => {
    const { container: logo } = await renderWithProviders(<Logo />);
    const { container: variant } = await renderWithProviders(
      <LogoVariant holiday={getHoliday(new Date())} />
    );
    await nextLayout();

    expect(logo.innerHTML).toBe(variant.innerHTML);
  });
});

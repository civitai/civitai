/**
 * The logo sits in the header on every page. A holiday animation that loops, or that moves the
 * decoration with top/right, keeps an idle tab repainting for as long as it is open.
 */
import '@mantine/core/styles.css';
import { afterAll, describe, expect, test, vi } from 'vitest';
import {
  renderWithProviders as renderWithAppProviders,
  nextLayout,
  withReducedMotion,
} from '../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { getHoliday, Logo, LogoVariant } from '~/components/Logo/Logo';

// The Twitch badge beside the logo asks tRPC whether the stream is live; it is not.
const renderWithProviders = (ui: React.ReactElement) =>
  renderWithAppProviders(
    <ScriptedTrpcNetwork answer={(path) => (path === 'system.getLiveNow' ? false : undefined)}>
      {ui}
    </ScriptedTrpcNetwork>
  );

// Logo reads the date once, when its module loads; fix it to a Christmas day before that import.
vi.hoisted(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 1));
});
afterAll(() => {
  vi.useRealTimers();
});

const holidays = ['christmas', 'halloween'] as const;
// 390 falls under the logo's phone container query, where the decorations peek out.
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

  test.each(widths)(
    'the Christmas deer glow twinkles for as long as the deer shows at %ipx',
    async (width) => {
      const animations = animationsOf(await renderLogo('christmas', width));
      const endOf = (name: RegExp) =>
        animations.find((a) => name.test(a.animationName))?.effect?.getComputedTiming().endTime;

      expect(endOf(/prance|peekOutDeer/)).toBeGreaterThan(0);
      expect(endOf(/twinkle/)).toBe(endOf(/prance|peekOutDeer/));
    }
  );

  test.each(holidays)(
    'the %s logo peeks out on phones without moving top or right',
    async (holiday) => {
      const peeks = animationsOf(await renderLogo(holiday, 390)).filter((a) =>
        /peekOut/.test(a.animationName)
      );

      expect(peeks.length, 'the phone peek animation is running').toBe(1);
      const animated = (peeks[0].effect as KeyframeEffect)
        .getKeyframes()
        .flatMap((frame) => Object.keys(frame));
      expect(animated).not.toContain('top');
      expect(animated).not.toContain('right');
    }
  );

  test.each(cases)(
    'the %s logo at %ipx does not animate with reduced motion',
    async (holiday, width) => {
      await withReducedMotion(async () => {
        expect(animationsOf(await renderLogo(holiday, width))).toEqual([]);
      });
    }
  );

  test('Logo renders the holiday of the date its module loaded on', async () => {
    const { container: logo } = await renderWithProviders(<Logo />);
    const { container: christmas } = await renderWithProviders(<LogoVariant holiday="christmas" />);
    const { container: plain } = await renderWithProviders(<LogoVariant holiday={null} />);
    await nextLayout();

    expect(christmas.innerHTML).not.toBe(plain.innerHTML);
    expect(logo.innerHTML).toBe(christmas.innerHTML);
  });

  // Thanksgiving 2026 is Thursday, November 26th.
  test.each([
    [new Date(2026, 9, 15), 'halloween'],
    [new Date(2026, 10, 25), null],
    [new Date(2026, 10, 26), 'christmas'],
    [new Date(2026, 11, 25), 'christmas'],
    [new Date(2026, 11, 26), null],
    [new Date(2026, 5, 10), 'pride'],
    [new Date(2026, 2, 16), null],
  ] as const)('getHoliday(%s) is %s', (date, holiday) => {
    expect(getHoliday(date)).toBe(holiday);
  });
});

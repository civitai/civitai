import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { CustomNumberFlow } from '~/components/Metrics/CustomNumberFlow';
import { nextLayout, pixelRows, renderWithProviders } from '../../../test/geometry-setup';

/**
 * A digit's window shows the whole of its own glyph. Some fonts paint a digit a pixel or two above
 * its row, so a window that stops at the row edge cuts off the top of the digit. Each case compares
 * the ink inside the window with the same glyph drawn with the window clip off.
 *
 * The font here is a local sans-serif with its ascent lowered so that its digit tops sit above the
 * row, in every engine, rather than any one real font: the ones that do this are platform fonts
 * CI does not have.
 */

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const FONT = 'CnfLowAscent';
const style = document.createElement('style');
style.textContent = `@font-face {
  font-family: '${FONT}';
  src: local('Liberation Sans'), local('Arial'), local('Helvetica'), local('DejaVu Sans');
  ascent-override: 54%;
  descent-override: 25%;
  line-gap-override: 0%;
}`;

beforeAll(() => {
  document.head.appendChild(style);
});
afterAll(() => {
  style.remove();
});
afterEach(() => {
  document.documentElement.style.fontSize = '';
});

/** First and last device-pixel row with ink in the columns under `box`, down the whole of `host`. */
async function inkRows(host: Element, box: DOMRect) {
  const hostBox = host.getBoundingClientRect();
  const column = new DOMRect(box.left, hostBox.top, box.width, hostBox.height);
  // Any non-white pixel, so the gradient's red counts as ink too.
  const rows = await pixelRows(host, column, (r, g, b) => Math.min(r, g, b) < 200);
  const first = rows.findIndex((n) => n > 0);
  const last = rows.findLastIndex((n) => n > 0);
  return { first, last };
}

async function renderCounts(gradient: boolean, bleed?: string) {
  document.documentElement.style.fontSize = '16px';
  await document.fonts.load(`20px ${FONT}`);
  // A missing local font falls back silently to one with no lowered ascent, where no digit
  // reaches past its row and every case below would pass for nothing.
  const face = [...document.fonts].find((f) => f.family.replace(/"/g, '') === FONT);
  expect(face?.status, `${FONT} loaded from a local font`).toBe('loaded');
  await renderWithProviders(
    <div
      style={{
        background: '#fff',
        color: '#000',
        fontFamily: FONT,
        fontSize: 20,
        ['--buzz-gradient' as string]: 'linear-gradient(#000 50%, #e00 50%)',
        ['--buzz-gradient-top' as string]: '#000',
        ['--buzz-gradient-bottom' as string]: '#e00',
      }}
    >
      {DIGITS.map((n) => (
        <div key={n} data-testid={`row${n}`} style={{ padding: 10, width: 'fit-content' }}>
          <CustomNumberFlow value={n} gradient={gradient} />
        </div>
      ))}
    </div>
  );
  if (bleed)
    document.querySelectorAll('[data-testid="cnf-digit"]').forEach((d) => {
      (d.parentElement as HTMLElement).style.setProperty('--cnf-bleed', bleed);
    });
  await nextLayout();
  await Promise.all(document.getAnimations().map((a) => a.finished));
}

/** Per digit whose window cuts its glyph, the ink rows shown and the glyph's own rows. */
async function cutDigits() {
  const cut: Record<number, string> = {};
  for (const n of DIGITS) {
    const row = document.querySelector(`[data-testid="row${n}"]`)!;
    const digit = row.querySelector<HTMLElement>('[data-testid="cnf-digit"]')!;
    const box = digit.getBoundingClientRect();
    const shown = await inkRows(row, box);

    // The same glyph with nothing clipping it: window overflow visible, the other rows hidden,
    // and the digit painted in plain text colour, since the gradient paints only inside its row.
    digit.style.overflow = 'visible';
    [...digit.firstElementChild!.children].forEach((r, i) => {
      const el = r as HTMLElement;
      if (i !== n) el.style.visibility = 'hidden';
      el.style.background = 'none';
      el.style.setProperty('-webkit-text-fill-color', '#000');
    });
    await nextLayout();
    const whole = await inkRows(row, box);

    if (shown.first !== whole.first || shown.last !== whole.last)
      cut[n] = `shown rows ${shown.first}..${shown.last}, glyph rows ${whole.first}..${whole.last}`;
  }
  return cut;
}

describe('CustomNumberFlow digit window', () => {
  test.each([
    ['a plain count', false],
    ['a gradient count', true],
  ])('%s shows the whole of each digit', async (_, gradient) => {
    await renderCounts(gradient);

    expect(await cutDigits()).toEqual({});
  });

  test('a window with no bleed cuts the top of the digits', async () => {
    await renderCounts(false, '0px');

    expect(Object.keys(await cutDigits()).length).toBeGreaterThan(0);
  });

  // Nothing around a count moves: the count's box and baseline are the same as with no bleed.
  test.each([12, 14, 20])('keeps the box and baseline of a count at %ipx', async (size) => {
    document.documentElement.style.fontSize = '16px';
    await renderWithProviders(
      <div style={{ fontSize: size, fontWeight: 700 }}>
        {['3px', '0px'].map((bleed) => (
          <div
            key={bleed}
            data-testid={`bleed${bleed}`}
            style={{ display: 'flex', alignItems: 'baseline' }}
          >
            <span data-testid="label">x</span>
            <CustomNumberFlow value={1234} />
          </div>
        ))}
      </div>
    );
    document
      .querySelector('[data-testid="bleed0px"] [data-testid="cnf-digit"]')!
      .parentElement!.style.setProperty('--cnf-bleed', '0px');
    await nextLayout();
    const measure = (bleed: string) => {
      const host = document.querySelector(`[data-testid="bleed${bleed}"]`)!;
      const count = host.querySelector('[data-testid="cnf-digit"]')!.parentElement!;
      const hostTop = host.getBoundingClientRect().top;
      return {
        host: host.getBoundingClientRect().height,
        count: count.getBoundingClientRect().height,
        countTop: count.getBoundingClientRect().top - hostTop,
        labelTop:
          host.querySelector('[data-testid="label"]')!.getBoundingClientRect().top - hostTop,
      };
    };

    const withBleed = measure('3px');
    const without = measure('0px');
    for (const key of Object.keys(without) as (keyof typeof without)[])
      expect(withBleed[key], key).toBeCloseTo(without[key], 2);
  });
});

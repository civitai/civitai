import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { CustomNumberFlow } from '~/components/Metrics/CustomNumberFlow';
import { nextLayout, renderWithProviders } from '../../../test/geometry-setup';

/**
 * A digit's window shows the whole of its own glyph. The window clips at the edge of the digit's
 * row, and some fonts paint a digit a pixel or two above its row, which cut off the top of the
 * visible digit. Each case compares the ink inside the window with the same glyph drawn with the
 * window clip off.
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

async function screenshotPixels(host: Element) {
  const base64 = await page.elementLocator(host).screenshot({ save: false });
  const img = new Image();
  img.src = `data:image/png;base64,${base64}`;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0);
  const { data } = ctx.getImageData(0, 0, img.width, img.height);
  return {
    data,
    width: img.width,
    height: img.height,
    scale: img.width / host.getBoundingClientRect().width,
  };
}

/** First and last device-pixel row with ink in the columns under `box`, across the whole of `host`. */
async function inkRows(host: Element, box: DOMRect) {
  const { data, width, height, scale } = await screenshotPixels(host);
  const hostBox = host.getBoundingClientRect();
  const x0 = Math.floor((box.left - hostBox.left) * scale);
  const x1 = Math.ceil((box.right - hostBox.left) * scale);
  let first = -1;
  let last = -1;
  for (let y = 0; y < height; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      if (Math.min(data[i], data[i + 1], data[i + 2]) < 200) {
        if (first < 0) first = y;
        last = y;
        break;
      }
    }
  }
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

  // Control: a window that stops at the row edge does cut these digits, so the cases above test it.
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

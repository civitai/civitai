import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { CustomNumberFlow } from '~/components/Metrics/CustomNumberFlow';
import { nextLayout, renderWithProviders } from '../../../test/geometry-setup';

/**
 * A gradient count's digit shows the gradient's own colour wherever its glyph reaches past the row
 * into the bleed, not the tile repeated from the other end. A balance split over two accounts is a
 * vertical two-band gradient (green over yellow here); a digit whose top paints a pixel above its
 * row must still start green, not show a thin yellow line.
 *
 * The font is a local sans-serif with its ascent lowered so digit tops sit above the row in every
 * engine, standing in for a platform font (Segoe UI) that CI does not have.
 */

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const FONT = 'CnfLowAscent';
const GREEN = '#2f9e44';
const YELLOW = '#fab005';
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

async function pixels(host: Element) {
  const base64 = await page.elementLocator(host).screenshot({ save: false });
  const img = new Image();
  img.src = `data:image/png;base64,${base64}`;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0);
  return { data: ctx.getImageData(0, 0, img.width, img.height).data, width: img.width };
}

/** 'G', 'Y' or '.' per device-pixel row of `host`: which band's colour its ink has. */
async function bandRows(host: Element) {
  const { data, width } = await pixels(host);
  const rows: string[] = [];
  for (let i = 0; i < data.length; i += width * 4) {
    let green = 0;
    let yellow = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = [data[i + x * 4], data[i + x * 4 + 1], data[i + x * 4 + 2]];
      if (g > r + 20 && g > b + 20) green++;
      else if (r > 200 && g > 130 && b < 120) yellow++;
    }
    rows.push(green ? 'G' : yellow ? 'Y' : '.');
  }
  return rows.join('');
}

async function renderCounts() {
  document.documentElement.style.fontSize = '16px';
  await document.fonts.load(`20px ${FONT}`);
  // A missing local font falls back silently to one whose digits stay inside the row, where the
  // case below would pass for nothing.
  const face = [...document.fonts].find((f) => f.family.replace(/"/g, '') === FONT);
  expect(face?.status, `${FONT} loaded from a local font`).toBe('loaded');
  await renderWithProviders(
    <div
      style={{
        background: '#fff',
        fontFamily: FONT,
        fontSize: 20,
        fontWeight: 700,
        ['--buzz-gradient' as string]: `linear-gradient(to bottom, ${GREEN} 50%, ${YELLOW} 50%)`,
        ['--buzz-gradient-top' as string]: GREEN,
        ['--buzz-gradient-bottom' as string]: YELLOW,
      }}
    >
      {DIGITS.map((n) => (
        <div key={n} data-testid={`row${n}`} style={{ padding: 10, width: 'fit-content' }}>
          <CustomNumberFlow value={n} gradient />
        </div>
      ))}
    </div>
  );
  await nextLayout();
  await Promise.all(document.getAnimations().map((a) => a.finished));
}

describe('CustomNumberFlow gradient bleed', () => {
  test('each digit starts in the gradient top colour, never the bottom one', async () => {
    await renderCounts();

    const wrong: Record<number, string> = {};
    for (const n of DIGITS) {
      const rows = await bandRows(document.querySelector(`[data-testid="row${n}"]`)!);
      const first = rows.search(/[GY]/);
      expect(first, `digit ${n} has ink`).toBeGreaterThanOrEqual(0);
      if (rows[first] !== 'G') wrong[n] = rows;
    }
    expect(wrong).toEqual({});
  });

  // Control: with the bleed turned off nothing paints past the row, so the same probe has to read
  // green. If this fails the probe is misreading colours, and the case above proves nothing.
  test('control: with no bleed every digit starts green', async () => {
    await renderCounts();
    document.querySelectorAll('[data-testid="cnf-digit"]').forEach((d) => {
      (d.parentElement as HTMLElement).style.setProperty('--cnf-bleed', '0px');
    });
    await nextLayout();

    for (const n of DIGITS) {
      const rows = await bandRows(document.querySelector(`[data-testid="row${n}"]`)!);
      expect(rows[rows.search(/[GY]/)], `digit ${n}`).toBe('G');
    }
  });
});

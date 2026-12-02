import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { AnimatedCount } from '~/components/Metrics/AnimatedCount';
import { CustomNumberFlow } from '~/components/Metrics/CustomNumberFlow';
import { nextLayout, renderWithProviders } from '../../../test/geometry-setup';

/**
 * A digit's window shows that digit and nothing of its neighbours in the stack, even when the
 * stack lands a few pixels off. Each case pushes the stack 3 CSS px off and counts the separate
 * bands of ink inside the window: the digit's own glyph is one band, and any second band is a
 * neighbour showing.
 */

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

afterEach(() => {
  document.documentElement.style.fontSize = '';
});

/** Per device-pixel row inside `box`, how many pixels match `hit`, from a screenshot of `host`. */
async function pixelRows(
  host: Element,
  box: DOMRect,
  hit: (r: number, g: number, b: number) => boolean
) {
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
  const hostBox = host.getBoundingClientRect();
  const scale = img.width / hostBox.width;
  const x0 = Math.floor((box.left - hostBox.left) * scale);
  const x1 = Math.ceil((box.right - hostBox.left) * scale);
  const y0 = Math.floor((box.top - hostBox.top) * scale);
  const y1 = Math.ceil((box.bottom - hostBox.top) * scale);
  const rows: number[] = [];
  for (let y = y0; y < y1; y++) {
    let n = 0;
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * 4;
      if (hit(data[i], data[i + 1], data[i + 2])) n++;
    }
    rows.push(n);
  }
  return rows;
}

const inkRows = (host: Element, box: DOMRect) => pixelRows(host, box, (r) => r < 128);
/** The gradient's red half. */
const redRows = (host: Element, box: DOMRect) =>
  pixelRows(host, box, (r, g, b) => r > 150 && g < 90 && b < 90);

/** Runs of consecutive inked rows. */
function bands(rows: number[]) {
  const out: [number, number][] = [];
  rows.forEach((v, i) => {
    if (!v) return;
    const last = out[out.length - 1];
    if (last && last[1] === i - 1) last[1] = i;
    else out.push([i, i]);
  });
  return out;
}

async function windowBands(shiftPx: number, gap?: string) {
  document.documentElement.style.fontSize = '16px';
  renderWithProviders(
    <div style={{ background: '#fff', color: '#000', fontSize: 14, fontWeight: 700 }}>
      {DIGITS.map((n) => (
        <div key={n} data-testid={`row${n}`} style={{ padding: 10, width: 60 }}>
          <AnimatedCount value={n} abbreviate={false} />
        </div>
      ))}
    </div>
  );
  await nextLayout();
  await Promise.all(document.getAnimations().map((a) => a.finished));
  const out: Record<number, [number, number][]> = {};
  for (const n of DIGITS) {
    const row = document.querySelector(`[data-testid="row${n}"]`)!;
    const digit = row.querySelector<HTMLElement>('[data-testid="cnf-digit"]')!;
    if (gap) {
      digit.parentElement!.style.setProperty('--cnf-gap', gap);
      digit.parentElement!.style.setProperty('--cnf-bleed', '0px');
    }
    (digit.firstElementChild as HTMLElement).style.translate = `0 ${shiftPx}px`;
    await nextLayout();
    out[n] = bands(await inkRows(row, digit.getBoundingClientRect()));
  }
  return out;
}

describe('CustomNumberFlow digit window', () => {
  test.each([-3, 3])('shows only its own digit with the stack %ipx off', async (shift) => {
    const perDigit = await windowBands(shift);

    for (const n of DIGITS) {
      expect(perDigit[n].length, `digit ${n}: ink bands ${JSON.stringify(perDigit[n])}`).toBe(1);
    }
  });

  // Control: with the rows touching (no gap, no bleed), the same shift shows a neighbour, so the cases above test it.
  test('shows a neighbour with the stack 3px off when the rows touch', async () => {
    const perDigit = await windowBands(-3, '0px');

    expect(DIGITS.filter((n) => perDigit[n].length > 1).length).toBeGreaterThan(0);
  });
});

// The gradient is clipped to the digits' text, one tile per stack row. A tile out of step with the
// rows would paint each digit with a different slice of it.
test('a gradient count paints every digit with the same slice of the gradient', async () => {
  renderWithProviders(
    <div
      data-testid="gradient"
      style={{
        background: '#fff',
        fontSize: 14,
        fontWeight: 700,
        padding: 10,
        width: 'fit-content',
        ['--buzz-gradient' as string]: 'linear-gradient(#000 50%, #e00 50%)',
      }}
    >
      <CustomNumberFlow value={1234567890} gradient />
    </div>
  );
  await nextLayout();
  const host = document.querySelector('[data-testid="gradient"]')!;
  const digits = [...host.querySelectorAll<HTMLElement>('[data-testid="cnf-digit"]')];
  expect(digits).toHaveLength(10);
  const firstRed: Record<string, number> = {};
  for (const digit of digits) {
    firstRed[digit.dataset.digit!] = (await redRows(host, digit.getBoundingClientRect())).findIndex(
      (n) => n > 0
    );
  }
  const rows = Object.values(firstRed);
  expect(Math.min(...rows), `first red row per digit ${JSON.stringify(firstRed)}`).toBeGreaterThan(
    0
  );
  expect(
    Math.max(...rows) - Math.min(...rows),
    `first red row per digit ${JSON.stringify(firstRed)}`
  ).toBeLessThanOrEqual(1);
});

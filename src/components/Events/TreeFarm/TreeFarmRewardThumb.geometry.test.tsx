/**
 * The Tree Farm garland reward (a ContentDecoration with a cssFrame) rendered as a single gold dot in
 * the goal bar: the slot's badge-fit rule (`[&>div]:!w-auto`) took the sample card's fixed width away,
 * so the card collapsed. Tailwind utilities are inert in the `component` project, so this is measured
 * here, against the real cascade.
 */
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { PHONE_VIEWPORT, renderAtViewport } from '../../../../test/geometry-setup';
import { TreeFarmRewardThumb } from './TreeFarmRewardThumb';

const garland = {
  id: 4882,
  name: 'Tree Farm Ornament Garland',
  type: 'ContentDecoration',
  data: { cssFrame: 'linear-gradient(90deg, #8a6a1c 4%, #f5d77a 47%, #8a6a1c 95%)' },
};

describe('a content-decoration reward thumbnail', () => {
  test.each([
    ['row', 64, 40],
    ['chip', 36, 25],
  ] as const)('in the %s slot is a framed card, not a dot', async (slot, px, min) => {
    await renderAtViewport(
      <TreeFarmRewardThumb
        reward={garland as never}
        slot={slot}
        className={slot === 'row' ? 'h-16 min-w-16' : 'size-9'}
        imgMax={slot === 'row' ? '[&_img]:max-h-16' : '[&_img]:max-h-8'}
        fallback={null}
      />
    );
    const card = page.getByTestId('reward-frame').element().firstElementChild as HTMLElement;
    const { width, height } = card.getBoundingClientRect();
    expect({ width: width >= min, height: height >= min, fits: height <= px }).toEqual({
      width: true,
      height: true,
      fits: true,
    });
  });
});

/**
 * The Snowy Farm background is a 3:1 banner. Fitted like a badge it sat small in a gray-padded
 * box on the event page and was cropped to a square in the home header's 36px slot.
 */
describe('a background reward thumbnail', () => {
  const ROW = 'h-16 min-w-16 max-w-[200px] rounded-lg bg-black/55 px-2';
  const CHIP = 'size-9 rounded-lg bg-black/55';
  const DESKTOP = { width: 1280, height: 900 };
  async function bannerUrl(width: number, height: number) {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#2a6';
    ctx.fillRect(0, 0, width, height);
    return URL.createObjectURL(await canvas.convertToBlob({ type: 'image/png' }));
  }

  test.each([
    // The callers' slot sizing and backing: TreeFarmGoalCard (row) and the home header's SlimGoal (chip).
    // A row stacks the banner above its text on a phone, so it keeps full height; a chip sits
    // beside the goal bar, so it is shorter there.
    ['row', 'desktop', ROW, '[&_img]:max-h-14', 64],
    ['row', 'phone', ROW, '[&_img]:max-h-14', 64],
    ['chip', 'desktop', CHIP, '[&_img]:max-h-8', 36],
    ['chip', 'phone', CHIP, '[&_img]:max-h-8', 24],
  ] as const)(
    'in the %s slot on %s fills the slot at its own aspect ratio',
    async (slot, device, className, imgMax, px) => {
      const url = await bannerUrl(450, 144);
      await renderAtViewport(
        <TreeFarmRewardThumb
          reward={
            {
              id: 1,
              name: 'Snowy',
              type: 'ProfileBackground',
              data: { url, type: 'image' },
            } as never
          }
          slot={slot}
          className={className}
          imgMax={imgMax}
          fallback={null}
        />,
        device === 'phone' ? PHONE_VIEWPORT : DESKTOP
      );
      const frame = page.getByTitle('Snowy').element() as HTMLElement;
      const img = frame.querySelector('img') as HTMLImageElement;
      await expect.poll(() => img.complete && img.naturalWidth > 0).toBe(true);
      const f = frame.getBoundingClientRect();
      const i = img.getBoundingClientRect();
      expect({
        frameHeight: Math.round(f.height),
        imageFillsFrame: [Math.round(i.width - f.width), Math.round(i.height - f.height)],
        aspect: Math.round((i.width / i.height) * 10) / 10,
      }).toEqual({ frameHeight: px, imageFillsFrame: [0, 0], aspect: 3.1 });
    }
  );

  test.each([
    ['row', 'desktop', ROW, 192],
    ['row', 'phone', ROW, 192],
    ['chip', 'desktop', CHIP, 108],
    ['chip', 'phone', CHIP, 72],
  ] as const)(
    'in the %s slot on %s holds its width before the image loads',
    async (slot, device, className, minWidth) => {
      const url = await bannerUrl(450, 144);
      URL.revokeObjectURL(url); // never loads, like a slow or failed fetch
      await renderAtViewport(
        <TreeFarmRewardThumb
          reward={
            {
              id: 1,
              name: 'Snowy',
              type: 'ProfileBackground',
              data: { url, type: 'image' },
            } as never
          }
          slot={slot}
          className={className}
          imgMax="[&_img]:max-h-8"
          fallback={null}
        />,
        device === 'phone' ? PHONE_VIEWPORT : DESKTOP
      );
      const { width } = page.getByTitle('Snowy').element().getBoundingClientRect();
      expect(Math.round(width)).toBeGreaterThanOrEqual(minWidth);
    }
  );
});

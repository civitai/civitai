/**
 * The Tree Farm garland reward (a ContentDecoration with a cssFrame) rendered as a single gold dot in
 * the goal bar: the slot's badge-fit rule (`[&>div]:!w-auto`) took the sample card's fixed width away,
 * so the card collapsed. Tailwind utilities are inert in the `component` project, so this is measured
 * here, against the real cascade.
 */
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderAtViewport } from '../../../../test/geometry-setup';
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

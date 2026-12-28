import { afterEach, describe, expect, it, vi } from 'vitest';

// Next camel-cases a stylesheet's class names (`wide-tile` is `wideTile`); this runner does not.
vi.mock('~/components/Profile/Sections/ShowcaseGrid.module.scss', async (importOriginal) => {
  const { default: classes } = await importOriginal<{ default: Record<string, string> }>();
  const camel = (name: string) => name.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
  const byCamel = Object.fromEntries(Object.entries(classes).map(([k, v]) => [camel(k), v]));
  return { default: { ...classes, ...byCamel } };
});

import { cleanup } from 'vitest-browser-react';
import { IconHeart } from '@tabler/icons-react';
import type { ComponentProps } from 'react';
import { LOADABLE_IMAGE_DATA_URI, renderAtViewport } from '../../../../test/geometry-setup';
import { FeedCard } from '~/components/Cards/FeedCard';
import { ProfileSection } from '~/components/Profile/ProfileSection';
import { ShowcaseGrid, ShowcaseImageTile } from '~/components/Profile/Sections/ShowcaseGrid';
import classes from '~/components/Profile/ProfileSection.module.css';

afterEach(() => cleanup());

type Decoration = Pick<ComponentProps<typeof FeedCard>, 'frameDecoration' | 'eventDecoration'>;
const tile = (i: number, width: number, height: number, decoration?: Decoration) => (
  <ShowcaseImageTile key={i} image={{ width, height }}>
    {(aspectRatio) => (
      <FeedCard aspectRatio={aspectRatio} className={`card-${aspectRatio}`} {...decoration}>
        <div />
      </FeedCard>
    )}
  </ShowcaseImageTile>
);
const portrait = (i: number) => tile(i, 832, 1216);
const wide = (i: number, decoration?: Decoration) => tile(i, 1920, 1080, decoration);
const frame = {
  frameDecoration: { id: 1, data: { cssFrame: 'linear-gradient(red, blue)' } },
} as Decoration;
const hat = {
  eventDecoration: { type: 'hat', event: 'holiday', url: LOADABLE_IMAGE_DATA_URI },
} as Decoration;

async function renderShowcase(items: React.ReactNode[], width: number) {
  await renderAtViewport(
    <div className="@container" style={{ width }}>
      <div className={classes.profileSection}>
        <ProfileSection title="Showcase" icon={<IconHeart />}>
          <ShowcaseGrid itemCount={items.length} rows={2}>
            {items}
          </ShowcaseGrid>
        </ProfileSection>
      </div>
    </div>,
    { width: Math.max(width, 390), height: 900 }
  );
  const boxes = (kind: string) =>
    [...document.querySelectorAll(`.card-${kind}`)].map((el) => el.getBoundingClientRect());
  return { portraits: boxes('portrait'), wides: boxes('fill') };
}

describe('a wide image in the profile Showcase', () => {
  it('spans two columns, level with the portrait cards in its row', async () => {
    const { portraits, wides } = await renderShowcase([portrait(0), wide(1), portrait(2)], 1172);
    const [card] = portraits;
    const [tile] = wides;
    expect(tile.top).toBe(card.top);
    expect(tile.height).toBeCloseTo(card.height, 0);
    // Two cards and the 16px of margin between them.
    expect(tile.width).toBeCloseTo(card.width * 2 + 16, 0);
  });

  it('keeps a portrait card height in a row with no portrait card', async () => {
    const { portraits, wides } = await renderShowcase([wide(0), wide(1), portrait(2)], 1172);
    expect(wides[0].top).toBe(wides[1].top);
    expect(wides[0].height).toBeCloseTo(portraits[0].height, 0);
  });

  it.each([
    ['a frame', frame],
    ['a hat', hat],
  ])('keeps the portrait card height when it wears %s', async (_, decoration) => {
    const { portraits, wides } = await renderShowcase(
      [portrait(0), wide(1, decoration), portrait(2)],
      1172
    );
    expect(wides[0].height).toBeGreaterThan(portraits[0].height - 20);
    expect(wides[0].width).toBeGreaterThan(portraits[0].width * 2 - 20);
  });

  it('fills the hole it leaves at a row end with a later card', async () => {
    // Four columns: the wide tile cannot start in the fourth, and the last portrait card takes it.
    const { portraits, wides } = await renderShowcase(
      [portrait(0), portrait(1), portrait(2), wide(3), portrait(4)],
      1172
    );
    expect(portraits[3].top).toBe(portraits[0].top);
    expect(wides[0].top).toBeGreaterThan(portraits[0].top);
  });

  it('is a portrait card in the phone carousel', async () => {
    const { portraits, wides } = await renderShowcase([portrait(0), wide(1), portrait(2)], 390);
    expect(wides[0].width).toBeCloseTo(portraits[0].width, 0);
    expect(wides[0].height).toBeCloseTo(portraits[0].height, 0);
  });

  it('keeps 7:9 in a phone carousel of only wide images', async () => {
    const { wides } = await renderShowcase([wide(0), wide(1)], 390);
    expect(wides[0].height).toBeCloseTo((wides[0].width * 9) / 7, 0);
  });
});

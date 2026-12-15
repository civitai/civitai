import { afterEach, describe, expect, it } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { IconPhoto } from '@tabler/icons-react';
import clsx from 'clsx';
import { nextLayout, renderAtViewport } from '../../../../test/geometry-setup';
import { ProfileSection } from '~/components/Profile/ProfileSection';
import { ShowcaseGrid } from '~/components/Profile/Sections/ShowcaseGrid';
import classes from '~/components/Profile/ProfileSection.module.css';
import { profileContentClassName } from '~/components/Profile/profile-content-class';

// A hand-made copy of the overview's panel structure (`src/pages/user/[username]/index.tsx` inside the
// AppLayout scroll area's `@container` and ProfileLayout2's real content wrapper class): keep it in step.
afterEach(() => cleanup());

const SIDEBAR = 320;
// A feed card is 320px on desktop and up to 450px as a phone's single column.
const CARD_MIN = 230;
const CARD_MAX = 410;
// `$carousel-peek` in ShowcaseGrid.module.scss.
const CAROUSEL_PEEK = 24;

function Shelf({ testId }: { testId: string }) {
  return (
    <div className={classes.profileSection}>
      <ProfileSection title={testId} icon={<IconPhoto />}>
        <ShowcaseGrid itemCount={12} rows={2}>
          {Array.from({ length: 12 }, (_, i) => (
            <div key={i} data-card={testId} style={{ aspectRatio: '7 / 9' }} />
          ))}
        </ShowcaseGrid>
      </ProfileSection>
    </div>
  );
}

function Overview({ width }: { width: number }) {
  return (
    <div className="@container" data-overview style={{ width }}>
      <div className={profileContentClassName}>
        <div data-profile-redesign-header />
        <div className={classes.panelLayout}>
          <div className={classes.panelCell}>
            <Shelf testId="full" />
          </div>
          {['left', 'right'].map((side) => (
            <div key={side} className={clsx(classes.panelCell, classes.panelCellHalf)}>
              <Shelf testId={side} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const cardWidth = (testId: string) =>
  document.querySelector(`[data-card="${testId}"]`)!.getBoundingClientRect().width;

describe('overview shelves in the redesign panels', () => {
  it('keep every card within the feed card range from a tablet to an ultrawide', async () => {
    await renderAtViewport(<Overview width={800} />, { width: 3440, height: 900 });
    const overview = document.querySelector<HTMLElement>('[data-overview]')!;
    const outside: string[] = [];
    // Above screens.sm (768) the shelves are grids; below it they are fixed-width carousels.
    for (let width = 800; width <= 3440 - SIDEBAR; width += 16) {
      overview.style.width = `${width}px`;
      await nextLayout();
      for (const testId of ['full', 'left', 'right']) {
        const w = cardWidth(testId);
        if (w < CARD_MIN || w > CARD_MAX) outside.push(`${testId}@${width}: ${Math.round(w)}px`);
      }
    }
    expect(outside).toEqual([]);
  });

  // 1440 leaves 1120px of content: past screens.md, short of the screens.lg the halves pair at.
  it.each([1280, 1440, 1920, 3440])(
    'at a %ipx window, sits two halves side by side only once each fits two cards',
    async (viewport) => {
      await renderAtViewport(<Overview width={viewport - SIDEBAR} />, {
        width: viewport,
        height: 900,
      });
      const [left, right] = [...document.querySelectorAll(`.${classes.panelCellHalf}`)].map((el) =>
        el.getBoundingClientRect()
      );
      expect(left.top === right.top).toBe(viewport >= 1920);
    }
  );

  it('on a phone, runs each card to within 6px of the screen edge with a 12px inset', async () => {
    await renderAtViewport(<Overview width={390} />, { width: 390, height: 900 });
    const card = document.querySelector<HTMLElement>(`.${classes.profileSection}`)!;
    const header = card.firstElementChild!.getBoundingClientRect();
    const box = card.getBoundingClientRect();
    expect([box.left, 390 - box.right]).toEqual([6, 6]);
    // 1px border + the inset.
    expect(header.left - box.left).toBe(13);
  });

  // A card that shows only a few px is all frame: a content decoration reads as a stray edge.
  it('on a phone, shows each card beside the centred one by at least a clear peek', async () => {
    await renderAtViewport(<Overview width={320} />, { width: 430, height: 900 });
    const overview = document.querySelector<HTMLElement>('[data-overview]')!;
    const slivers: string[] = [];
    for (let width = 320; width <= 430; width += 2) {
      overview.style.width = `${width}px`;
      await nextLayout();
      const cards = [...document.querySelectorAll('[data-card="full"]')];
      const grid = cards[0].parentElement!;
      for (const centred of [null, cards[1]]) {
        if (centred) centred.scrollIntoView({ inline: 'center', block: 'nearest' });
        else grid.scrollLeft = 0;
        await nextLayout();
        const clip = grid.getBoundingClientRect();
        for (const card of cards) {
          const box = card.getBoundingClientRect();
          const shown = Math.min(box.right, clip.right) - Math.max(box.left, clip.left);
          if (shown > 0 && shown < CAROUSEL_PEEK) slivers.push(`${width}: ${Math.round(shown)}px`);
        }
      }
    }
    expect(slivers).toEqual([]);
  });
});

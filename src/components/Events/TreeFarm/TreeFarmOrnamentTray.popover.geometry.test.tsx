import { MantineProvider } from '@mantine/core';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PHONE_VIEWPORT, renderAtViewport } from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import styles from '~/components/Events/TreeFarm/TreeFarm.module.scss';
import { TreeFarmOrnamentTray } from '~/components/Events/TreeFarm/TreeFarmOrnamentTray';
import type { TreeFarmMine, TreeFarmTree } from '~/components/Events/TreeFarm/tree-farm.types';
import { theme } from '~/providers/ThemeProvider';

const tree: TreeFarmTree = {
  treeId: 1,
  slot: 1,
  number: 327,
  imageId: 701,
  postId: 1,
  image: null,
  ornaments: 0,
  status: 'line',
  shipsAt: null,
};

const mine = (count: number): TreeFarmMine => ({
  starterCosmeticId: 1,
  ornaments: Array.from({ length: count }, (_, i) => ({
    cosmeticId: i + 1,
    name: `Ornament ${i + 1}`,
    url: null,
    shape: null,
    color: null,
    tier: null,
    hungToday: false,
  })),
  readyToday: count,
  nextResetAt: new Date('2026-12-11T00:00:00Z'),
});

/**
 * The +N list on a line card, in the real cascade and the app theme. The dropdown is not portalled,
 * so the card (`overflow: hidden`) clips it. `cosmetic.getSticker` is never answered: every tile is
 * still waiting for its art, which is when the list used to collapse to a narrow empty strip.
 * Card widths: 245px is the narrowest desktop 3-column card (768px @sm, 16px page gutters);
 * 358px and 328px are the one-column card on 390px and 360px phones.
 */
async function openList(
  count: number,
  cardWidth: number,
  viewport: { width: number; height: number }
) {
  await renderAtViewport(
    <MantineProvider theme={theme}>
      <ScriptedTrpcNetwork
        staleTime={Infinity}
        answer={(path) =>
          path === 'event.getAccess'
            ? 'open'
            : path === 'treeFarm.getMine'
            ? mine(count)
            : undefined
        }
      >
        <FixedSessionProvider user={{ id: 1, username: 'me' }}>
          <div className="flex justify-end">
            <div
              data-testid="card"
              style={{ width: cardWidth }}
              className={`${styles.surface} flex flex-col gap-3 rounded-2xl p-3`}
            >
              {/* Stands in for the tree image, which gives the card its height. */}
              <div className="aspect-square w-full" />
              <TreeFarmOrnamentTray tree={tree} />
            </div>
          </div>
        </FixedSessionProvider>
      </ScriptedTrpcNetwork>
    </MantineProvider>,
    viewport
  );
  await page.getByRole('button', { name: `${count - 5} more ornaments` }).click();
  await expect.element(page.getByRole('list')).toBeVisible();
  const list = page.getByRole('list').element();
  return {
    list,
    dropdown: list.closest('.mantine-Popover-dropdown') as HTMLElement,
    card: page.getByTestId('card').element(),
  };
}

/** Whether a user sees `el` at its centre: false when it is clipped or covered. */
const visibleAtCentre = (el: Element) => {
  const r = el.getBoundingClientRect();
  return (
    document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('button') === el
  );
};

describe('the +N ornament list on a line card', () => {
  for (const [label, cardWidth, viewport] of [
    ['desktop 3-column, narrowest', 245, { width: 800, height: 900 }],
    ['desktop 3-column, widest', 369, { width: 1280, height: 900 }],
    ['390px phone', 358, PHONE_VIEWPORT],
    ['360px phone', 328, { width: 360, height: 780 }],
  ] as const) {
    test(`shows four visible columns before their art loads (${label})`, async () => {
      const { list, dropdown, card } = await openList(10, cardWidth, viewport);
      const tiles = [...list.querySelectorAll('button')];
      const widths = tiles.slice(0, 4).map((t) => Math.round(t.getBoundingClientRect().width));
      expect(Math.min(...widths), `tile widths ${widths}`).toBeGreaterThanOrEqual(36);

      const box = dropdown.getBoundingClientRect();
      const cardBox = card.getBoundingClientRect();
      expect({
        left: box.left >= cardBox.left,
        right: box.right <= cardBox.right,
        top: box.top >= cardBox.top,
        bottom: box.bottom <= cardBox.bottom,
      }).toEqual({ left: true, right: true, top: true, bottom: true });
      expect({
        firstTile: visibleAtCentre(tiles[0]),
        fourthTile: visibleAtCentre(tiles[3]),
      }).toEqual({ firstTile: true, fourthTile: true });

      // Mantine closes on Escape only from inside the dropdown, as a keyboard user would be.
      tiles[0].focus();
      await userEvent.keyboard('{Escape}');
      await expect.element(page.getByRole('list')).not.toBeInTheDocument();
    });
  }

  test('scrolls a long collection instead of growing past 22rem', async () => {
    const { list } = await openList(80, 369, { width: 1280, height: 900 });
    const viewportEl = list.closest('.mantine-ScrollArea-viewport') as HTMLElement;
    expect(viewportEl.clientHeight).toBeLessThanOrEqual(22 * 16);
    expect(viewportEl.scrollHeight).toBeGreaterThan(viewportEl.clientHeight);
  });
});

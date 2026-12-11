import { Container, MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderAtViewport } from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { TreeFarmOrnamentShelf } from '~/components/Events/TreeFarm/TreeFarmOrnamentShelf';
import { AppProvider } from '~/providers/AppProvider';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import { theme } from '~/providers/ThemeProvider';

const item = (id: number, usedToday = false, soldOut = false) => ({
  id,
  title: `Uncommon ${id}`,
  unitAmount: 500,
  availableQuantity: soldOut ? 1 : null,
  meta: soldOut ? { purchases: 1 } : null,
  cosmetic: { id: 100 + id, data: { tier: 'uncommon' } },
  dailyBlue: { usedToday },
});
const shopOf = (usedToday: boolean, soldOut: boolean) => [
  {
    id: 1,
    items: Array.from({ length: 6 }, (_, i) => ({ shopItem: item(i + 1, usedToday, soldOut) })),
  },
];

const answersFor = (
  usedToday: boolean,
  soldOut: boolean,
  blueBalance = 5000
): Record<string, unknown> => ({
  'cosmeticShop.getShop': shopOf(usedToday, soldOut),
  'event.getAccess': 'open',
  'treeFarm.getMine': { starterCosmeticId: null, ornaments: [], readyToday: 0, nextResetAt: null },
  // Funded, so the button draws enabled as a player who can buy sees it.
  'buzz.getBuzzAccount': { blue: blueBalance, yellow: 5000, green: 5000 },
});

// The narrowest column at each grid step (cols change at Mantine's xs/sm/md/lg), plus the two
// widths the clipped label was seen at.
const VIEWPORTS = [360, 390, 576, 768, 992, 1200, 1280].map((width) => ({ width, height: 900 }));

async function renderShelf(
  viewport: { width: number; height: number },
  usedToday = false,
  soldOut = false,
  { blueBalance, sent }: { blueBalance?: number; sent?: { path: string; input: unknown }[] } = {}
) {
  const answers = answersFor(usedToday, soldOut, blueBalance);
  await renderAtViewport(
    <MantineProvider theme={theme}>
      <Notifications />
      <ScriptedTrpcNetwork
        staleTime={Infinity}
        answer={(path, input) => {
          sent?.push({ path, input });
          return answers[path];
        }}
      >
        <FixedSessionProvider user={{ id: 1, username: 'me' }}>
          <AppProvider
            {...({
              settings: {},
              domain: 'green',
              host: 'civitai.com',
              serverDomains: {},
              availableOAuthProviders: [],
              verifiedBot: null,
              isAuthed: true,
            } as unknown as React.ComponentProps<typeof AppProvider>)}
          >
            <FixedFeatureFlagsProvider flags={{ buzz: true }}>
              {/* The event page's container and the shop card's padding. */}
              <Container size="lg">
                <div className="p-4">
                  <TreeFarmOrnamentShelf event="treefarm2026" color="red" />
                </div>
              </Container>
            </FixedFeatureFlagsProvider>
          </AppProvider>
        </FixedSessionProvider>
      </ScriptedTrpcNetwork>
    </MantineProvider>,
    viewport
  );
}

const inside = (a: DOMRect, b: DOMRect) =>
  a.left >= b.left - 0.5 &&
  a.right <= b.right + 0.5 &&
  a.top >= b.top - 0.5 &&
  a.bottom <= b.bottom + 0.5;

describe('the Blue buy button on an ornament tile', () => {
  for (const viewport of VIEWPORTS) {
    test(`sits whole inside the tile, under the Buy pill, at ${viewport.width}px`, async () => {
      await renderShelf(viewport);
      const blueButton = page.getByTestId('ornament-buy-blue').first();
      await expect.element(blueButton).toBeEnabled();

      const button = document.querySelector<HTMLElement>('[data-testid="ornament-buy-blue"]')!;
      const tile = button.closest<HTMLElement>('[data-tier]')!;
      expect(tile, 'the Blue button is inside a tile frame').not.toBeNull();
      const green = tile.querySelector<HTMLElement>('[data-testid="tile-buy"]')!;
      const caption = tile.querySelector<HTMLElement>('[data-testid="ornament-blue-caption"]')!;
      const b = button.getBoundingClientRect();
      const g = green.getBoundingClientRect();
      const c = caption.getBoundingClientRect();
      expect({
        text: button.textContent,
        // Its own button, not inside the tile's preview button.
        nested: !!button.parentElement!.closest('button'),
        buttonInTile: inside(b, tile.getBoundingClientRect()),
        underGreen: b.top >= g.bottom,
        sameWidthAsGreen: Math.abs(b.width - g.width) < 1,
        contentNotCut: button.scrollWidth <= button.clientWidth,
        oneLine: b.height < 2 * g.height,
        captionUnder: c.top >= b.bottom && inside(c, tile.getBoundingClientRect()),
      }).toEqual({
        text: 'Buy500',
        nested: false,
        buttonInTile: true,
        underGreen: true,
        sameWidthAsGreen: true,
        contentNotCut: true,
        oneLine: true,
        captionUnder: true,
      });
    });
  }

  test("is gone, caption and all, once today's Blue buy is spent", async () => {
    await renderShelf(VIEWPORTS[0], true);
    await expect.element(page.getByTestId('tile-buy').first()).toBeVisible();
    expect({
      tiles: document.querySelectorAll('[data-tier]').length,
      blue: document.querySelectorAll('[data-testid="ornament-buy-blue"]').length,
      caption: document.querySelectorAll('[data-testid="ornament-blue-caption"]').length,
      usedButton: document.body.textContent?.includes('Blue used today'),
    }).toEqual({ tiles: 6, blue: 0, caption: 0, usedButton: false });
  });

  // A sold-out tile is dimmed: an offer inside it would look disabled and still take the click.
  test('is not offered on a sold-out tile', async () => {
    await renderShelf(VIEWPORTS[0], false, true);
    await expect.element(page.getByText('Sold out').first()).toBeVisible();
    expect(document.querySelectorAll('[data-testid="ornament-buy-blue"]').length).toBe(0);
  });

  test('spends Blue on this item at its price', async () => {
    const sent: { path: string; input: unknown }[] = [];
    await renderShelf(VIEWPORTS[0], false, false, { sent });
    const blueButton = page.getByTestId('ornament-buy-blue').first();
    await expect.element(blueButton).toBeEnabled();
    await blueButton.click();
    await expect
      .poll(() => sent.filter((op) => op.path === 'cosmeticShop.purchaseShopItem'))
      .toEqual([
        {
          path: 'cosmeticShop.purchaseShopItem',
          input: expect.objectContaining({
            shopItemId: 1,
            payWith: 'blue',
            expectedUnitAmount: 500,
          }),
        },
      ]);
  });

  // Yellow and green are funded here: only the Blue balance may count toward the Blue buy.
  test('sends no purchase when Blue is short, whatever the other balances', async () => {
    const sent: { path: string; input: unknown }[] = [];
    await renderShelf(VIEWPORTS[0], false, false, { blueBalance: 100, sent });
    const blueButton = page.getByTestId('ornament-buy-blue').first();
    await expect.element(blueButton).toBeEnabled();
    await blueButton.click();
    await expect.element(page.getByText('Not enough Buzz')).toBeVisible();
    expect(sent.map((op) => op.path)).not.toContain('cosmeticShop.purchaseShopItem');
  });
});

import { Container, MantineProvider } from '@mantine/core';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderAtViewport } from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { TreeFarmOrnamentShelf } from '~/components/Events/TreeFarm/TreeFarmOrnamentShelf';
import { AppProvider } from '~/providers/AppProvider';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import { theme } from '~/providers/ThemeProvider';

const item = (id: number) => ({
  id,
  title: `Uncommon ${id}`,
  unitAmount: 500,
  availableQuantity: null,
  meta: null,
  cosmetic: { id: 100 + id, data: { tier: 'uncommon' } },
  dailyBlue: { usedToday: false },
});
const shop = [{ id: 1, items: Array.from({ length: 6 }, (_, i) => ({ shopItem: item(i + 1) })) }];

const answers: Record<string, unknown> = {
  'cosmeticShop.getShop': shop,
  'event.getAccess': 'open',
  'treeFarm.getMine': { starterCosmeticId: null, ornaments: [], readyToday: 0, nextResetAt: null },
};

// The narrowest column at each grid step (cols change at Mantine's xs/sm/md/lg), plus the two
// widths the bug was seen at.
const VIEWPORTS = [360, 390, 576, 768, 992, 1200, 1280].map((width) => ({ width, height: 900 }));

describe('the Blue buy button on an ornament tile', () => {
  for (const viewport of VIEWPORTS) {
    test(`shows its whole label and price inside its column at ${viewport.width}px`, async () => {
      await renderAtViewport(
        <MantineProvider theme={theme}>
          <ScriptedTrpcNetwork staleTime={Infinity} answer={(path) => answers[path]}>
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
      await expect.element(page.getByTestId('ornament-buy-blue').first()).toBeVisible();
      const button = document.querySelector<HTMLElement>('[data-testid="ornament-buy-blue"]')!;
      const label = button.querySelector<HTMLElement>('.mantine-Text-root')!;
      const column = button.parentElement!.getBoundingClientRect();
      const b = button.getBoundingClientRect();
      const l = label.getBoundingClientRect();
      expect({
        text: label.textContent,
        buttonInColumn: b.left >= column.left - 0.5 && b.right <= column.right + 0.5,
        labelInButton:
          l.left >= b.left && l.right <= b.right && l.top >= b.top && l.bottom <= b.bottom,
        priceInButton: [...button.querySelectorAll('.mantine-Badge-root')].every((el) => {
          const p = el.getBoundingClientRect();
          return p.left >= b.left && p.right <= b.right;
        }),
        labelNotCut: label.scrollWidth <= label.clientWidth,
        buttonWidth: Math.round(b.width),
      }).toMatchObject({
        buttonInColumn: true,
        labelInButton: true,
        priceInButton: true,
        labelNotCut: true,
      });
    });
  }
});

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { SpotlightEditor } from '~/components/Moderation/Spotlight/SpotlightEditor';
import type { SpotlightCardRow } from '~/components/Moderation/Spotlight/spotlight-card.api';

const card = (id: number, extra: Partial<SpotlightCardRow> = {}): SpotlightCardRow => ({
  id,
  position: id,
  enabled: false,
  title: `Card ${id}`,
  color: 'indigo',
  songId: null,
  hook: null,
  href: null,
  buttons: [],
  badges: [],
  cover: null,
  updatedAt: '2026-12-08T10:00:00.000Z',
  skipReason: null,
  heroPosition: null,
  live: false,
  ...extra,
});

let cards: SpotlightCardRow[] = [];
let releaseWrite: (() => void) | null = null;
const fetchMock = vi.fn(async (url: string) => {
  if (url.includes('/list?')) return new Response(JSON.stringify({ items: cards }));
  // A write stays in flight until the test releases it.
  await new Promise<void>((resolve) => (releaseWrite = resolve));
  return new Response(JSON.stringify({ id: 1 }));
});

beforeEach(() => {
  cards = [];
  releaseWrite = null;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  releaseWrite?.();
  vi.unstubAllGlobals();
});

describe('SpotlightEditor', () => {
  test('marks the cards on the hero by place, and why an enabled card would not show', async () => {
    cards = [
      card(1, { enabled: true, heroPosition: 1, live: true }),
      card(2, { enabled: true, skipReason: 'cover not scanned yet' }),
      card(3),
    ];
    await renderWithProviders(<SpotlightEditor />);

    await expect.element(page.getByText('On hero #1')).toBeVisible();
    expect(page.getByText(/^On hero #/).elements()).toHaveLength(1);
    await expect.element(page.getByText('Would not show: cover not scanned yet')).toBeVisible();
  });

  test("a write shows loading on that card's control only, and holds every other write", async () => {
    cards = [card(1), card(2)];
    await renderWithProviders(<SpotlightEditor />);
    const enable = page.getByRole('button', { name: 'Enable' });
    await expect.element(enable.nth(1)).toBeVisible();

    await enable.nth(1).click();

    await expect.element(enable.nth(1)).toHaveAttribute('data-loading', 'true');
    expect(enable.nth(0).element().hasAttribute('data-loading')).toBe(false);
    expect(enable.nth(0).element()).toBeDisabled();
    expect(page.getByRole('button', { name: 'Move down' }).nth(0).element()).toBeDisabled();
    const [url, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
    expect(url).toBe('/api/mod/landing-spotlight-card/enable');
    expect(JSON.parse(String(init.body))).toEqual({ id: 2, updatedAt: card(2).updatedAt });

    releaseWrite?.();
    await expect.element(enable.nth(1)).not.toHaveAttribute('data-loading');
    await expect.element(enable.nth(0)).toBeEnabled();
  });
});

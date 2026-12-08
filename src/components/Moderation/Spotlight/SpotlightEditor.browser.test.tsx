import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { SpotlightEditor } from '~/components/Moderation/Spotlight/SpotlightEditor';
import type { SpotlightRow } from '~/components/Moderation/Spotlight/spotlight.api';

const row = (id: number, extra: Partial<SpotlightRow> = {}): SpotlightRow => ({
  id,
  position: id,
  enabled: false,
  title: `Row ${id}`,
  hook: null,
  isLaunch: false,
  entityType: 'Model',
  entityId: 100 + id,
  modelVersionId: null,
  articleId: null,
  coverImageId: null,
  createdById: 1,
  updatedAt: '2026-12-08T10:00:00.000Z',
  skipReason: null,
  heroPosition: null,
  thumbnail: null,
  ...extra,
});

let rows: SpotlightRow[] = [];
let releaseWrite: (() => void) | null = null;
const fetchMock = vi.fn(async (url: string) => {
  if (url.includes('/list?')) return new Response(JSON.stringify({ items: rows }));
  // A write stays in flight until the test releases it.
  await new Promise<void>((resolve) => (releaseWrite = resolve));
  return new Response(JSON.stringify({ id: 1 }));
});

beforeEach(() => {
  rows = [];
  releaseWrite = null;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  releaseWrite?.();
  vi.unstubAllGlobals();
});

describe('SpotlightEditor', () => {
  test('marks the rows on the hero by place, and a live passing row that does not fit', async () => {
    rows = [
      row(1, { enabled: true, heroPosition: 1 }),
      row(2, { enabled: true }),
      row(3, { enabled: true, skipReason: 'model not found' }),
      row(4),
    ];
    await renderWithProviders(<SpotlightEditor />);

    await expect.element(page.getByText('On hero #1')).toBeVisible();
    expect(page.getByText(/^On hero #/).elements()).toHaveLength(1);
    // Only row 2: row 3 fails its checks and row 4 is off.
    expect(page.getByText('Live, past the 7th').elements()).toHaveLength(1);
    await expect.element(page.getByText('Would not show: model not found')).toBeVisible();
  });

  test("a write shows loading on that row's control only, and holds every other write", async () => {
    rows = [row(1), row(2)];
    await renderWithProviders(<SpotlightEditor />);
    const enable = page.getByRole('button', { name: 'Enable' });
    await expect.element(enable.nth(1)).toBeVisible();

    await enable.nth(1).click();

    await expect.element(enable.nth(1)).toHaveAttribute('data-loading', 'true');
    expect(enable.nth(0).element().hasAttribute('data-loading')).toBe(false);
    expect(enable.nth(0).element()).toBeDisabled();
    expect(page.getByRole('button', { name: 'Move down' }).nth(0).element()).toBeDisabled();
    const [url, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
    expect(url).toBe('/api/mod/landing-spotlight/enable');
    expect(JSON.parse(String(init.body))).toEqual({ id: 2, updatedAt: row(2).updatedAt });

    releaseWrite?.();
    await expect.element(enable.nth(1)).not.toHaveAttribute('data-loading');
    await expect.element(enable.nth(0)).toBeEnabled();
  });
});

/**
 * The "Sponsored" label shares the card's top row with the type, base model and status chips. It
 * must not cover any of them, and it must take a click although the row lets clicks fall through.
 *
 * Geometry tier: the row only wraps and the click only falls through with the real cascade.
 */
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as ModelCardContextModule from '~/components/Cards/ModelCardContext';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import cardStyles from '~/components/CardTemplates/AspectRatioCard.module.scss';

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ sponsoredModelSlots: true }),
}));
vi.mock('~/components/CardTemplates/AspectRatioImageCard', () => ({
  AspectRatioImageCard: ({ header }: { header: React.ReactNode }) => (
    <div data-testid="card" className="relative size-full">
      <div className={cardStyles.header}>{header}</div>
    </div>
  ),
}));
vi.mock('~/components/Cards/ModelCardContext', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelCardContextModule>()),
  useModelCardContext: () => ({ useModelVersionRedirect: false, hasSaleProvider: true }),
  useModelSaleBadge: () => undefined,
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => null }));
vi.mock('~/hooks/useShowsSfwFace', () => ({ useShowsSfwFace: () => false }));
vi.mock('~/components/Cards/ModelCardContextMenu', () => ({
  ModelCardContextMenu: () => <div style={{ width: 30, height: 30 }} />,
}));
vi.mock('~/components/Cards/components/RemixButton', () => ({ RemixButton: () => null }));
vi.mock('~/components/CivitaiLink/CivitaiLinkManageButton', () => ({
  CivitaiLinkManageButton: () => null,
}));

import { ModelCard } from '~/components/Cards/ModelCard';
import { nextLayout, renderAtViewport } from '../../../test/geometry-setup';

const model = {
  id: 1,
  name: 'Test Model',
  type: 'TextualInversion',
  availability: 'Public',
  mode: 'Archived',
  publishedAt: new Date(),
  lastVersionAt: new Date(),
  hasActivePaidAccess: true,
  hashes: [],
  images: [],
  user: { id: 2, username: 'creator' },
  version: { id: 3, baseModel: 'SD 1.5' },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;

const overlaps = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

test.each([320, 200])('at %ipx wide the label covers no other chip', async (width) => {
  await renderAtViewport(
    <div style={{ width, height: 400 }}>
      <ModelCard data={model} sponsored />
    </div>
  );
  await nextLayout();

  const label = page.getByRole('button', { name: /^Sponsored/ }).element();
  const chips = Array.from(
    document.querySelectorAll('[data-testid="card"] .mantine-Badge-root')
  ).filter((chip) => !label.contains(chip));
  // Type and base model, recency, paid access, archived.
  expect(chips).toHaveLength(4);
  const covered = chips.filter((chip) =>
    overlaps(label.getBoundingClientRect(), chip.getBoundingClientRect())
  );
  expect(covered.map((chip) => chip.textContent)).toEqual([]);
});

test('a click on the label explains it', async () => {
  await renderAtViewport(
    <div style={{ width: 320, height: 400 }}>
      <ModelCard data={model} sponsored />
    </div>
  );
  await page.getByRole('button', { name: /^Sponsored/ }).click();
  await expect.element(page.getByText('Why am I seeing this?')).toBeVisible();
});

test('a card that is not sponsored carries no label', async () => {
  await renderAtViewport(
    <div style={{ width: 320, height: 400 }}>
      <ModelCard data={model} />
    </div>
  );
  await expect.element(page.getByText('New')).toBeVisible();
  expect(page.getByRole('button', { name: /^Sponsored/ }).elements()).toHaveLength(0);
});

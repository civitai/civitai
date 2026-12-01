// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CosmeticsUtil from '~/components/Cosmetics/cosmetics.util';

/**
 * A seeded ornament is `data: { event: 'treefarm2026', ornament: true }`. Chat, comments and the
 * image placer all read `useOwnedSticker()`, so this is the layer that keeps an ornament out of
 * them. A caller opts in with `includeOrnaments`.
 */
const mocks = vi.hoisted(() => ({ sticker: [] as Record<string, unknown>[] }));

vi.mock('~/components/Cosmetics/cosmetics.util', async (importOriginal) => ({
  ...(await importOriginal<typeof CosmeticsUtil>()),
  useQueryUserCosmetics: () => ({ data: { sticker: mocks.sticker }, isLoading: false }),
}));

import { useOwnedSticker } from '~/components/Sticker/sticker.util';

const read = async (opts?: { includeOrnaments?: boolean }) => {
  let ids: number[] = [];
  const Probe = () => {
    ids = useOwnedSticker(opts).sticker.map((s) => s.id);
    return null;
  };
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement('div'));
  await act(async () => {
    root.render(createElement(Probe));
  });
  await act(async () => root.unmount());
  return ids;
};

const sticker = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Sticker ${id}`,
  data: { slug: `s-${id}`, url: `https://example.test/${id}.png`, ...extra },
  obtainedAt: new Date('2026-12-01'),
});

beforeEach(() => {
  mocks.sticker = [
    sticker(1),
    sticker(2, { event: 'treefarm2026', ornament: true }),
    // Flagged but not this event's: not an ornament, stays a normal sticker.
    sticker(3, { ornament: true }),
  ];
});

describe('useOwnedSticker and ornaments', () => {
  it('keeps a Tree Farm ornament out of every ordinary picker', async () => {
    expect(await read()).toEqual([1, 3]);
  });
  it('returns it in tree mode', async () => {
    expect(await read({ includeOrnaments: true })).toEqual([1, 2, 3]);
  });
});

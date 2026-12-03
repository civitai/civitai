import { describe, expect, it } from 'vitest';
import { afterStarterClaimed } from '~/components/Events/TreeFarm/tree-farm.data';

describe('afterStarterClaimed', () => {
  // The tree modal drafts the ornament with art from user.getCosmetics. Left stale, a just-claimed
  // starter shows as ready while hanging it draws nothing.
  it("re-reads the owned cosmetics the draft draws from, not only the event's read", async () => {
    const invalidated: string[] = [];
    const read = (name: string) => ({
      invalidate: async () => void invalidated.push(name),
    });
    await afterStarterClaimed({
      treeFarm: { getMine: read('treeFarm.getMine') },
      user: { getCosmetics: read('user.getCosmetics') },
    });
    expect(invalidated.sort()).toEqual(['treeFarm.getMine', 'user.getCosmetics']);
  });
});

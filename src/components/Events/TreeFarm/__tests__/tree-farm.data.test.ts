import { describe, expect, it } from 'vitest';
import { afterStarterClaimed } from '~/components/Events/TreeFarm/tree-farm.data';

describe('afterStarterClaimed', () => {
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

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredSettings } from '../settings/stored';

const stored = vi.hoisted(() => ({ current: {} as StoredSettings }));
vi.mock('../settings/runtime', () => ({ storedSettings: async () => stored.current }));

import { apprenticeDeps } from './runtime';

afterEach(() => {
  delete process.env.KNIGHTS_APPRENTICE_SMITES;
  stored.current = {};
});

describe('apprenticeDeps.settings', () => {
  it('ignores KNIGHTS_APPRENTICE_SMITES', async () => {
    process.env.KNIGHTS_APPRENTICE_SMITES = 'off';
    expect((await apprenticeDeps.settings?.())?.smites).toBe(true);
  });

  it('follows the switch saved on the moderator page on every call', async () => {
    stored.current = { apprenticeSmites: false };
    expect((await apprenticeDeps.settings?.())?.smites).toBe(false);
    stored.current = { apprenticeSmites: true };
    expect((await apprenticeDeps.settings?.())?.smites).toBe(true);
  });
});

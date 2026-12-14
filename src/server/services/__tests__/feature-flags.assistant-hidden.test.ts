import { describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async () => false),
  isFliptSync: vi.fn(() => null),
  ensureFliptInitialized: vi.fn(async () => undefined),
  getFliptClientSync: vi.fn(() => null),
}));

import type { SessionUser } from '~/types/session';
import {
  computeUserFeatureFlagsOverlay,
  getFeatureFlagsAsync,
} from '~/server/services/feature-flags.service';

// The client merges the per-user toggle overlay over the host flags, so a user's saved
// `assistant: true` would bring CivBot back unless the flag is no longer toggleable.
describe('assistant is off while its provider is unavailable', () => {
  it('stays off for a signed-in user who had toggled it on', async () => {
    const user = { id: 9301, isModerator: false, tier: 'free' } as SessionUser;
    const host = await getFeatureFlagsAsync({ user });
    const merged = { ...host, ...computeUserFeatureFlagsOverlay({ assistant: true }, host) };
    expect(merged.assistant).toBeFalsy();
  });
});

import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as TrpcMod from '~/utils/trpc';
import type * as SessionProviderModule from '~/providers/SessionProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

/**
 * The provider copies `generationDataRequiresLogin` from the viewer's flags into the module the
 * generator store reads (`~/store/generation-data-login-flag`), so the store's `open()` decides
 * with the same value the rest of the page renders with.
 */

vi.mock('~/providers/SessionProvider', async (orig) => ({
  ...(await orig<typeof SessionProviderModule>()),
  useSession: () => ({ data: null, status: 'unauthenticated', update: async () => null }),
}));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  trpc: makeTrpcProxy(),
}));

// eslint-disable-next-line import/first
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
// eslint-disable-next-line import/first
import {
  isGenerationDataRequiresLogin,
  setGenerationDataRequiresLogin,
} from '~/store/generation-data-login-flag';

afterEach(() => setGenerationDataRequiresLogin(false));

describe('FeatureFlagsProvider and the generator store flag', () => {
  test('on in the flags: the store reads it on', async () => {
    await renderWithProviders(
      <FeatureFlagsProvider
        flags={{ generationDataRequiresLogin: true } as unknown as FeatureAccess}
      >
        <div />
      </FeatureFlagsProvider>
    );
    expect(isGenerationDataRequiresLogin()).toBe(true);
  });

  test('absent from the flags: the store reads it off, even if it was on before', async () => {
    setGenerationDataRequiresLogin(true);
    await renderWithProviders(
      <FeatureFlagsProvider flags={{} as FeatureAccess}>
        <div />
      </FeatureFlagsProvider>
    );
    expect(isGenerationDataRequiresLogin()).toBe(false);
  });
});

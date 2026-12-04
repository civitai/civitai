import { beforeEach, describe, expect, test, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import type * as FeatureFlagsProvider from '~/providers/FeatureFlagsProvider';

// `generationDataRequiresLogin`: while it is on, the procedure refuses a signed-out caller, so the
// panel must not send the request for one and shows a sign-in prompt in its place. Off, nothing
// changes for anyone.

const { useQuery } = vi.hoisted(() => ({
  useQuery: vi.fn((_input: unknown, opts?: { enabled?: boolean }) =>
    opts?.enabled === false
      ? { data: undefined, isLoading: false }
      : { data: { meta: { prompt: 'a lighthouse at dusk' }, resources: [] }, isLoading: false }
  ),
}));

const flags: { generationDataRequiresLogin?: boolean } = {};
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsProvider>()),
  useOptionalFeatureFlags: () => flags,
}));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: {
    image: {
      getGenerationData: { useQuery },
      removeResource: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
    useUtils: () => ({ image: { getGenerationData: { setData: vi.fn() } } }),
  },
}));

import { ImageGenerationData } from './ImageGenerationData';
import { renderWithProviders } from '../../../../test/component-setup';

beforeEach(() => {
  useQuery.mockClear();
  delete flags.generationDataRequiresLogin;
});

function enabledFlags() {
  return useQuery.mock.calls.map(([, opts]) => opts?.enabled);
}

describe('ImageGenerationData with generationDataRequiresLogin', () => {
  test('ON, signed out: no request, a sign-in prompt instead of the prompt text', async () => {
    flags.generationDataRequiresLogin = true;
    const { container } = renderWithProviders(<ImageGenerationData imageId={1} />);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="generation-data-sign-in"]')).toBeTruthy();
    });
    expect(container.textContent).toContain('Sign in to see generation data');
    expect(container.textContent).not.toContain('a lighthouse at dusk');
    expect(enabledFlags().length).toBeGreaterThan(0);
    expect(enabledFlags().every((enabled) => enabled === false)).toBe(true);
  });

  test('OFF, signed out: the request is sent and the prompt shows', async () => {
    const { container } = renderWithProviders(<ImageGenerationData imageId={1} />);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('a lighthouse at dusk');
    });
    expect(container.querySelector('[data-testid="generation-data-sign-in"]')).toBeNull();
    expect(enabledFlags().every((enabled) => enabled === true)).toBe(true);
  });

  test('ON, signed in: the request is sent and the prompt shows', async () => {
    flags.generationDataRequiresLogin = true;
    const { container } = renderWithProviders(<ImageGenerationData imageId={1} />, {
      user: { id: 1, isModerator: false },
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain('a lighthouse at dusk');
    });
    expect(container.querySelector('[data-testid="generation-data-sign-in"]')).toBeNull();
    expect(enabledFlags().every((enabled) => enabled === true)).toBe(true);
  });
});

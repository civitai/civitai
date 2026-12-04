import { beforeEach, describe, expect, test, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import type * as FeatureFlagsProvider from '~/providers/FeatureFlagsProvider';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

// The tools/techniques and external-source cards keep rendering for a signed-out viewer while
// `generationDataRequiresLogin` is on, from `image.getPublicProcessData`. Everyone else reads them
// from the full generation data, as before, with no second request.

const PROCESS = {
  tools: [{ id: 1, name: 'Upscaler', priority: 1, notes: null }],
  techniques: [{ id: 2, name: 'Inpainting', notes: null }],
  external: { source: { name: 'Studio' } },
  remixOfIds: [],
};

const { fullQuery, publicQuery } = vi.hoisted(() => ({
  fullQuery: vi.fn(),
  publicQuery: vi.fn(),
}));

const { flags } = vi.hoisted(() => ({
  flags: {} as { generationDataRequiresLogin?: boolean },
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsProvider>()),
  useOptionalFeatureFlags: () => flags,
}));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: makeTrpcProxy({
    'image.getGenerationData': { useQuery: fullQuery },
    'image.getPublicProcessData': { useQuery: publicQuery },
  }),
}));

import { ImageProcess } from './ImageProcess';
import { ImageExternalMeta } from './ImageExternalMeta';
import { renderWithProviders } from '../../../../test/component-setup';

const answer = (data: unknown) => (_input: unknown, opts?: { enabled?: boolean }) =>
  opts?.enabled === false ? { data: undefined } : { data };

beforeEach(() => {
  delete flags.generationDataRequiresLogin;
  fullQuery.mockReset().mockImplementation(answer({ ...PROCESS, meta: { prompt: 'secret' } }));
  publicQuery.mockReset().mockImplementation(answer(PROCESS));
});

const enabledOf = (q: typeof fullQuery) => q.mock.calls.map(([, opts]) => opts?.enabled);

function renderCards(user?: { id: number }) {
  return renderWithProviders(
    <div>
      <ImageProcess imageId={1} />
      <ImageExternalMeta imageId={1} />
    </div>,
    user ? { user } : {}
  );
}

describe('process cards with generationDataRequiresLogin', () => {
  test('ON, signed out: rendered from the public read; the full read is not sent', async () => {
    flags.generationDataRequiresLogin = true;
    const { container } = renderCards();

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Upscaler');
    });
    expect(container.textContent).toContain('Inpainting');
    expect(container.textContent).toContain('Studio');
    expect(enabledOf(fullQuery).every((e) => e === false)).toBe(true);
    expect(enabledOf(publicQuery).every((e) => e === true)).toBe(true);
  });

  test.each([
    ['OFF, signed out', false, undefined],
    ['ON, signed in', true, { id: 7 }],
  ])('%s: rendered from the full read; the public read is not sent', async (_l, on, user) => {
    if (on) flags.generationDataRequiresLogin = true;
    const { container } = renderCards(user);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Upscaler');
    });
    expect(container.textContent).toContain('Studio');
    expect(enabledOf(fullQuery).every((e) => e === true)).toBe(true);
    expect(enabledOf(publicQuery).every((e) => e === false)).toBe(true);
  });
});

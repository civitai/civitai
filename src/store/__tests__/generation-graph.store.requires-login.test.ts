import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TrpcModule from '~/utils/trpc';

/**
 * `generationDataRequiresLogin` in the generator's `open()`: while it is on, a signed-out browser
 * opening the generator from an image or video is sent to sign in instead of fetching generation
 * data the server would refuse. Off, or signed in, or a model version: the fetch runs as before.
 */

const { fetchMock, openLoginHere } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  openLoginHere: vi.fn(),
}));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpcVanilla: {
    generation: { getGenerationData: { query: (...args: unknown[]) => fetchMock(...args) } },
  },
}));
// Opens the sign-in popup: a browser window this test does not have.
vi.mock('~/components/Login/requireLogin', () => ({ openLoginHere }));
vi.mock('~/store/generation-panel.store', () => ({
  useGenerationPanelStore: {
    setState: vi.fn(),
    getState: () => ({ view: 'generate', opened: false, previousView: undefined }),
  },
}));
vi.mock('~/store/remix.store', () => ({
  remixStore: { setRemix: vi.fn(), clearRemix: vi.fn(), getData: () => null },
}));

import { useGenerationGraphStore } from '~/store/generation-graph.store';
import { setGenerationDataRequiresLogin } from '~/store/generation-data-login-flag';
import { useGenerationPanelStore } from '~/store/generation-panel.store';

// Every case opens a distinct id: `fetchGenerationData` caches per input.
let nextId = 1000;

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ resources: [], params: {}, remixOfId: undefined });
  openLoginHere.mockReset();
  vi.mocked(useGenerationPanelStore.setState).mockClear();
});

afterEach(() => {
  setGenerationDataRequiresLogin(false);
  vi.unstubAllGlobals();
});

function signIn() {
  vi.stubGlobal('window', { isAuthed: true });
}

describe('generator open() with generationDataRequiresLogin', () => {
  it.each(['image', 'video'] as const)(
    'ON, signed out, %s: sends to sign in, fetches nothing, opens no panel',
    async (type) => {
      setGenerationDataRequiresLogin(true);
      await useGenerationGraphStore.getState().open({ type, id: nextId++ });

      expect(openLoginHere).toHaveBeenCalledWith('image-gen');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(useGenerationPanelStore.setState).not.toHaveBeenCalled();
    }
  );

  it('OFF, signed out, image: fetches as before', async () => {
    await useGenerationGraphStore.getState().open({ type: 'image', id: nextId++ });

    expect(openLoginHere).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ON, signed in, image: fetches as before', async () => {
    setGenerationDataRequiresLogin(true);
    signIn();
    await useGenerationGraphStore.getState().open({ type: 'image', id: nextId++ });

    expect(openLoginHere).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ON, signed out, model version: fetches as before', async () => {
    setGenerationDataRequiresLogin(true);
    await useGenerationGraphStore.getState().open({ type: 'modelVersion', id: nextId++ });

    expect(openLoginHere).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

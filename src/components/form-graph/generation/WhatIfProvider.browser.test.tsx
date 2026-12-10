import { useEffect } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { renderWithProviders } from '../../../../test/component-setup';
import type * as PreBoostModule from '~/components/generation_v2/hooks/usePreBoost';
import type * as CurrentUserModule from '~/hooks/useCurrentUser';
import type * as ResourceDataProviderModule from '~/components/generation_v2/inputs/ResourceDataProvider';
import type * as SourceImageUploadModule from '~/components/Generation/Input/SourceImageUploadMultiple';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const seen = vi.hoisted(() => ({ payloads: [] as (Record<string, unknown> | null)[] }));

vi.mock('~/components/generation_v2/hooks/usePreBoost', async (orig) => ({
  ...(await orig<typeof PreBoostModule>()),
  usePreBoostWhatIf: ({ queryPayload }: { queryPayload: Record<string, unknown> | null }) => {
    seen.payloads.push(queryPayload);
    return {
      queryResult: { data: undefined, isFetching: false },
      preBoost: false,
      setPreBoost: () => undefined,
      download: undefined,
      boostRequired: false,
    };
  },
}));
vi.mock('~/hooks/useCurrentUser', async (orig) => ({
  ...(await orig<typeof CurrentUserModule>()),
  useCurrentUser: () => ({ id: 1 }),
}));
vi.mock('~/components/generation_v2/inputs/ResourceDataProvider', async (orig) => ({
  ...(await orig<typeof ResourceDataProviderModule>()),
  useResourceDataContext: () => ({
    isLoading: false,
    resources: [],
    getResourceData: () => undefined,
  }),
}));
vi.mock('~/components/Generation/Input/SourceImageUploadMultiple', async (orig) => ({
  ...(await orig<typeof SourceImageUploadModule>()),
  useImagesUploadingOrVerifying: () => false,
}));

// eslint-disable-next-line import/first
import { WhatIfProvider } from '~/components/form-graph/generation/WhatIfProvider';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

function makeStore() {
  const store = generationHub.createStore({ ext: EXT });
  store.set({
    workflow: 'txt2img',
    ecosystem: 'SDXL',
    quantity: 1,
    model: { id: 1, model: { type: 'Checkpoint' }, baseModel: 'SDXL 1.0' },
  } as Parameters<typeof store.set>[0]);
  return store;
}

describe('WhatIfProvider', () => {
  beforeEach(() => {
    seen.payloads = [];
  });

  // Remix/replay, the ?workflow= deep link and the model write-back all write the store from a
  // form effect, which runs before the provider subscribes.
  test('a store write in a child mount effect reaches the cost estimate', async () => {
    const store = makeStore();
    function RemixOnMount() {
      useEffect(() => {
        store.set({ quantity: 4 });
      }, []);
      return null;
    }

    await renderWithProviders(
      <WhatIfProvider store={store} ext={EXT}>
        <RemixOnMount />
      </WhatIfProvider>
    );

    expect(seen.payloads[0]?.quantity).toBe(1);
    await expect.poll(() => seen.payloads.at(-1)?.quantity).toBe(4);
  });

  test('a mount with no store write prices one form', async () => {
    const store = makeStore();
    await renderWithProviders(
      <WhatIfProvider store={store} ext={EXT}>
        <span />
      </WhatIfProvider>
    );

    expect(seen.payloads.length).toBeGreaterThan(0);
    expect(seen.payloads.every((p) => p?.quantity === 1)).toBe(true);
    expect(new Set(seen.payloads.map((p) => JSON.stringify(p))).size).toBe(1);
  });
});

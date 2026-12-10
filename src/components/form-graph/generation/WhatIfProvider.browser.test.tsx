import { useEffect } from 'react';
import { describe, expect, test } from 'vitest';
import { renderWithProviders } from '../../../../test/component-setup';
import { useEstimationParse } from '~/components/form-graph/generation/WhatIfProvider';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';
import type { GenerationStore } from './store';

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

/** Records the quantity each estimation parse priced. */
function renderParse(store: GenerationStore, child?: React.ReactNode) {
  const parsed: unknown[] = [];
  function Probe({ children }: { children?: React.ReactNode }) {
    const { parseResult } = useEstimationParse(store, EXT);
    parsed.push(parseResult.success ? (parseResult.data as { quantity?: unknown }).quantity : null);
    return <>{children}</>;
  }
  return { parsed, rendered: renderWithProviders(<Probe>{child}</Probe>) };
}

describe('useEstimationParse', () => {
  // Remix/replay, the ?workflow= deep link and the model write-back all write the store from a
  // form effect, which runs before the parse subscribes.
  test('a store write in a child mount effect reaches the estimation parse', async () => {
    const store = makeStore();
    function RemixOnMount() {
      useEffect(() => {
        store.set({ quantity: 4 });
      }, []);
      return null;
    }

    const { parsed, rendered } = renderParse(store, <RemixOnMount />);
    await rendered;

    expect(parsed[0]).toBe(1);
    await expect.poll(() => parsed.at(-1)).toBe(4);
  });

  test('a mount with no store write parses one form', async () => {
    const store = makeStore();
    const { parsed, rendered } = renderParse(store);
    await rendered;

    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.every((q) => q === 1)).toBe(true);
  });
});

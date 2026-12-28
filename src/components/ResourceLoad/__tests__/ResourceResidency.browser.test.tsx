import { focusManager } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import {
  ResidencyBatchProvider,
  ResidencyCollectorProvider,
  ResourceResidencyStatus,
  useRefreshResidencyOnOpen,
} from '~/components/ResourceLoad/ResourceResidency';
import type { ResourceLoadAvailability } from '~/server/schema/resource-load.schema';

type Input = { modelVersionIds?: number[]; fileIds?: number[] };

const CHECKPOINT = 101;
const LORAS = [201, 202, 203];
const PICKED_LORA = 204;
const PICKED_FILE = 9_204;

const EXTERNAL = 301;
const LOADING = 302;

const AVAILABILITY: Record<number, ResourceLoadAvailability> = {
  [CHECKPOINT]: { status: 'available', workers: 1 },
  201: { status: 'available', workers: 1 },
  202: { status: 'unavailable' },
  203: { status: 'queued', queuePosition: 1, lane: 'low' },
  [EXTERNAL]: { status: 'external' },
  [LOADING]: { status: 'loading', progress: 0.5, workers: 1, lane: 'low' },
};

function network() {
  const sent: Input[] = [];
  const answer = (path: string, input: unknown): unknown => {
    if (path !== 'resourceLoad.getResidency') return undefined;
    const { modelVersionIds = [], fileIds = [] } = input as Input;
    sent.push({ modelVersionIds, fileIds });
    return [
      ...modelVersionIds.map((id) => ({ modelVersionId: id, availability: AVAILABILITY[id] })),
      ...fileIds.map((id) => ({
        modelVersionId: PICKED_LORA,
        modelFileId: id,
        availability: { status: 'loading', progress: 0.25, workers: 1, lane: 'low' },
      })),
    ];
  };
  return { sent, answer };
}

/**
 * The generator form's residency rows, laid out as the inputs lay them out: the model card's row
 * stands alone (`ResourceSelectInput` has no batch provider), the additional resources sit under
 * `ResourceSelectMultipleInput`'s `ResidencyBatchProvider`, and a picked file is asked about as
 * that file.
 */
function GeneratorRows() {
  return (
    <>
      <ResourceResidencyStatus modelVersionId={CHECKPOINT} />
      <ResidencyBatchProvider modelVersionIds={[...LORAS, PICKED_LORA]}>
        {LORAS.map((id) => (
          <ResourceResidencyStatus key={id} modelVersionId={id} />
        ))}
        <ResourceResidencyStatus modelVersionId={PICKED_LORA} fileId={PICKED_FILE} />
      </ResidencyBatchProvider>
    </>
  );
}

afterEach(() => {
  vi.useRealTimers();
  focusManager.setFocused(undefined);
});

describe('generator form residency', () => {
  test('a model, three resources and a file pick share ONE residency request', async () => {
    const { sent, answer } = network();
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <ResidencyCollectorProvider>
          <GeneratorRows />
        </ResidencyCollectorProvider>
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );

    // Every row shows its own answer, the file pick included.
    await expect.element(page.getByText('Loaded', { exact: true }).nth(1)).toBeInTheDocument();
    await expect.element(page.getByText('Not loaded', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText('Queued to download')).toBeInTheDocument();
    await expect.element(page.getByText('Downloading 25%')).toBeInTheDocument();

    expect(sent).toEqual([{ modelVersionIds: [CHECKPOINT, ...LORAS], fileIds: [PICKED_FILE] }]);
  });

  // Control: the same rows without the collector are what the form sent before it — the model
  // card, the list and the file pick each ask on their own.
  test('without the collector the same rows send three requests', async () => {
    const { sent, answer } = network();
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <GeneratorRows />
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );

    await expect.poll(() => sent.length).toBe(3);
    expect(sent).toEqual(
      expect.arrayContaining([
        { modelVersionIds: [CHECKPOINT], fileIds: [] },
        { modelVersionIds: [...LORAS, PICKED_LORA], fileIds: [] },
        { modelVersionIds: [], fileIds: [PICKED_FILE] },
      ])
    );
  });
});

describe('residency refresh', () => {
  const reads = (sent: Input[], id: number) =>
    sent.filter((x) => x.modelVersionIds?.includes(id)).length;

  function Rows() {
    const [opened, setOpened] = useState(false);
    useRefreshResidencyOnOpen(opened);
    return (
      <>
        <ResourceResidencyStatus modelVersionId={EXTERNAL} />
        <ResourceResidencyStatus modelVersionId={LOADING} />
        <button type="button" onClick={() => setOpened((x) => !x)}>
          Toggle panel
        </button>
      </>
    );
  }

  async function renderRows() {
    const { sent, answer } = network();
    vi.useFakeTimers({ toFake: ['Date'] });
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <Rows />
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );
    await expect.element(page.getByText('No download needed')).toBeInTheDocument();
    await expect.element(page.getByText('Downloading 50%')).toBeInTheDocument();
    expect([reads(sent, EXTERNAL), reads(sent, LOADING)]).toEqual([1, 1]);
    return sent;
  }

  async function focusAfter(ms: number) {
    vi.setSystemTime(Date.now() + ms);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    // Let any refetch it started land: a focus during an in-flight fetch joins it rather than
    // starting another, which would hide a refetch from the count.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  test('a window focus past the stale window refetches a moving answer but not a settled one', async () => {
    const sent = await renderRows();

    await focusAfter(31_000);

    await expect.poll(() => reads(sent, LOADING)).toBe(2);
    expect(reads(sent, EXTERNAL)).toBe(1);
  });

  test('a moving answer refetches only past its 30 s window, a settled one never', async () => {
    const sent = await renderRows();

    await focusAfter(5_000);
    // At t+5 s, t+31 s and t+36 s: a 30 s window refetches only at t+31 s (2 reads in all); a
    // zero window would refetch on every focus (4).
    await focusAfter(26_000);
    await focusAfter(5_000);

    await expect.poll(() => reads(sent, LOADING)).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([reads(sent, EXTERNAL), reads(sent, LOADING)]).toEqual([1, 2]);
  });

  test('opening the panel still refreshes a settled answer', async () => {
    const sent = await renderRows();

    await page.getByRole('button', { name: 'Toggle panel' }).click();

    await expect.poll(() => reads(sent, EXTERNAL)).toBe(2);
    await expect.poll(() => reads(sent, LOADING)).toBe(2);
  });
});

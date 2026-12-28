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
  // While set, replies wait until `release()`, so a test can look at the form mid-request.
  let held: Promise<void> | null = null;
  let releaseHeld: () => void = () => undefined;
  const hold = () => {
    held = new Promise<void>((resolve) => (releaseHeld = () => resolve()));
  };
  const release = () => {
    held = null;
    releaseHeld();
  };
  const answer = (path: string, input: unknown): unknown => {
    if (path !== 'resourceLoad.getResidency') return undefined;
    const { modelVersionIds = [], fileIds = [] } = input as Input;
    sent.push({ modelVersionIds, fileIds });
    const reply = [
      ...modelVersionIds.map((id) => ({ modelVersionId: id, availability: AVAILABILITY[id] })),
      ...fileIds.map((id) => ({
        modelVersionId: PICKED_LORA,
        modelFileId: id,
        availability: { status: 'loading', progress: 0.25, workers: 1, lane: 'low' },
      })),
    ];
    return held ? held.then(() => reply) : reply;
  };
  return { sent, answer, hold, release };
}

/**
 * The generator form's residency rows as `origin/main` laid them out: the model card's row stood
 * alone, the additional resources sat under `ResourceSelectMultipleInput`'s
 * `ResidencyBatchProvider`, and a picked file was asked about as that file.
 */
function BaseLayoutRows() {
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

/** The rows as the form now lays them out: every row straight under the collector. */
function FormRows({ loras }: { loras: number[] }) {
  return (
    <>
      <ResourceResidencyStatus modelVersionId={CHECKPOINT} />
      {loras.map((id) => (
        <ResourceResidencyStatus key={id} modelVersionId={id} />
      ))}
      <ResourceResidencyStatus modelVersionId={PICKED_LORA} fileId={PICKED_FILE} />
    </>
  );
}

/** A form whose resource list the test edits, as adding or removing a LoRA does. */
function EditableForm({ initial }: { initial: number[] }) {
  const [loras, setLoras] = useState(initial);
  return (
    <>
      <FormRows loras={loras} />
      <button type="button" onClick={() => setLoras((x) => [...x, 203])}>
        Add LoRA
      </button>
      <button type="button" onClick={() => setLoras((x) => [...x, 202])}>
        Add other LoRA
      </button>
      <button type="button" onClick={() => setLoras((x) => x.slice(0, -1))}>
        Remove LoRA
      </button>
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
          <FormRows loras={LORAS} />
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

  // Control: without the collector, the layout the form had before sends a request per input.
  test('without the collector the same rows send three requests', async () => {
    const { sent, answer } = network();
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <BaseLayoutRows />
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

describe('editing a mounted form', () => {
  function renderEditable(initial: number[]) {
    const net = network();
    renderWithProviders(
      <ScriptedTrpcNetwork answer={net.answer} staleTime={Infinity}>
        <ResidencyCollectorProvider>
          <EditableForm initial={initial} />
        </ResidencyCollectorProvider>
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );
    return net;
  }

  test('adding a resource keeps the other rows showing while its request is pending', async () => {
    const { sent, hold, release } = renderEditable([201, 202]);
    await expect.element(page.getByText('Not loaded', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText('Downloading 25%')).toBeInTheDocument();

    hold();
    await page.getByRole('button', { name: 'Add LoRA' }).click();
    await expect.poll(() => sent.length).toBe(2);

    // Mid-request: every row already answered still shows it; the new one has nothing yet.
    expect(sent[1]).toEqual({
      modelVersionIds: [CHECKPOINT, 201, 202, 203],
      fileIds: [PICKED_FILE],
    });
    await expect.element(page.getByText('Loaded', { exact: true }).nth(1)).toBeInTheDocument();
    await expect.element(page.getByText('Not loaded', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText('Downloading 25%')).toBeInTheDocument();
    expect(page.getByText('Queued to download').elements()).toHaveLength(0);

    release();
    await expect.element(page.getByText('Queued to download')).toBeInTheDocument();
  });

  test('a resource added back after removal shows nothing until its own reply', async () => {
    const { sent, hold, release } = renderEditable([201, 203]);
    await expect.element(page.getByText('Queued to download')).toBeInTheDocument();
    await page.getByRole('button', { name: 'Remove LoRA' }).click();
    await page.getByRole('button', { name: 'Add other LoRA' }).click();
    await expect.element(page.getByText('Not loaded', { exact: true })).toBeInTheDocument();

    hold();
    await page.getByRole('button', { name: 'Add LoRA' }).click();
    await expect.poll(() => sent.length).toBe(4);

    // Its last answer went when its row did, so it is not shown again from before the removal.
    expect(page.getByText('Queued to download').elements()).toHaveLength(0);
    await expect.element(page.getByText('Not loaded', { exact: true })).toBeInTheDocument();

    release();
    await expect.element(page.getByText('Queued to download')).toBeInTheDocument();
  });

  test('a removed resource is left out of the next request', async () => {
    const { sent } = renderEditable([201, 202, 203]);
    await expect.element(page.getByText('Queued to download')).toBeInTheDocument();

    await page.getByRole('button', { name: 'Remove LoRA' }).click();

    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]).toEqual({ modelVersionIds: [CHECKPOINT, 201, 202], fileIds: [PICKED_FILE] });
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

  test('a reply mixing a settled and a moving answer still refetches on focus', async () => {
    const { sent, answer } = network();
    vi.useFakeTimers({ toFake: ['Date'] });
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <ResidencyCollectorProvider>
          <ResourceResidencyStatus modelVersionId={EXTERNAL} />
          <ResourceResidencyStatus modelVersionId={LOADING} />
        </ResidencyCollectorProvider>
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );
    await expect.element(page.getByText('Downloading 50%')).toBeInTheDocument();
    expect(sent).toEqual([{ modelVersionIds: [EXTERNAL, LOADING], fileIds: [] }]);

    await focusAfter(31_000);

    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]).toEqual({ modelVersionIds: [EXTERNAL, LOADING], fileIds: [] });
  });

  test('opening the panel still refreshes a settled answer', async () => {
    const sent = await renderRows();

    await page.getByRole('button', { name: 'Toggle panel' }).click();

    await expect.poll(() => reads(sent, EXTERNAL)).toBe(2);
    await expect.poll(() => reads(sent, LOADING)).toBe(2);
  });
});

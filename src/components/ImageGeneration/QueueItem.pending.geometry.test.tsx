import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import type { WorkflowStatus } from '@civitai/orchestration-client';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import {
  LOADABLE_IMAGE_DATA_URI,
  nextLayout,
  PHONE_VIEWPORT,
  renderAtViewport,
} from '../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { QueueItem } from '~/components/ImageGeneration/QueueItem';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { WorkflowData } from '~/shared/orchestrator/workflow-data';

// A queue card on a phone, with the next card right below it. As the card's outputs land, the
// card must not get taller, or the card below it moves: a layout shift the user didn't cause.
// Geometry project: the real app stylesheet, so the tiles are laid out as users see them.

/** null: an output listed by the orchestrator but not landed yet. */
type Output = { landed: true } | null;

/** `outputs` null: the orchestrator hasn't listed the step's outputs yet. */
function request({
  status,
  quantity,
  outputs,
  aspect,
  params,
}: {
  status: WorkflowStatus;
  quantity: number;
  outputs: Output[] | null;
  aspect: number;
  /** More request params: the requested size. */
  params?: Record<string, unknown>;
}) {
  return new WorkflowData(
    {
      id: 'wf-pending',
      status,
      createdAt: '2026-12-08T20:47:51.663Z',
      transactions: [],
      tags: [],
      metadata: {
        params: { workflow: 'txt2img', prompt: 'a lighthouse at dusk', quantity, ...params },
      },
      steps: [
        {
          $type: 'textToImage',
          name: '$0',
          status,
          metadata: {},
          output: (outputs ?? []).map((output, i) => ({
            type: 'image',
            id: `blob-${i}`,
            url: LOADABLE_IMAGE_DATA_URI,
            available: !!output?.landed,
            aspect,
          })),
        },
      ],
    } as never,
    { domain: { green: false } } as never
  );
}

/**
 * Each of `quantity` outputs landing in turn, preceded by `before` (the states the card passes
 * through first) and followed by `after`.
 */
function landing({
  quantity,
  listed,
  aspect = 0.75,
  before = ['processing'],
  after = [],
  params,
}: {
  quantity: number;
  listed: boolean;
  aspect?: number;
  before?: WorkflowStatus[];
  after?: WorkflowStatus[];
  params?: Record<string, unknown>;
}) {
  const waiting = listed ? Array<Output>(quantity).fill(null) : null;
  const all = Array.from({ length: quantity }, (): Output => ({ landed: true }));
  const states = before.map((status) =>
    request({ status, quantity, outputs: waiting, aspect, params })
  );
  for (let landed = 1; landed < quantity; landed++) {
    const outputs = all.map((output, i) => (i < landed ? output : null));
    states.push(request({ status: 'processing', quantity, outputs, aspect, params }));
  }
  for (const status of ['processing' as const, ...after])
    states.push(request({ status, quantity, outputs: all, aspect, params }));
  return states;
}

function Tree({ req, flags }: { req: WorkflowData; flags: Partial<FeatureAccess> }) {
  return (
    <ScriptedTrpcNetwork answer={() => undefined}>
      <SignedOutSessionProvider>
        <FeatureFlagsProvider flags={flags as FeatureAccess}>
          {/* One provider per test: tile sizes it records are keyed by provider and output id,
              and would otherwise carry over into the next test. */}
          <IntersectionObserverProvider id={expect.getState().currentTestName ?? 'queue'}>
            <QueueItem id="wf-pending" request={req} />
            <div data-testid="next-card" style={{ height: 200 }}>
              the next card
            </div>
          </IntersectionObserverProvider>
        </FeatureFlagsProvider>
      </SignedOutSessionProvider>
    </ScriptedTrpcNetwork>
  );
}

type LayoutShift = PerformanceEntry & { value: number; hadRecentInput: boolean };

/**
 * Renders the first state at a phone's width, then each next one, and returns the layout-shift
 * score between them, how far the next card moved, and the outputs grid's height in each state.
 */
async function shiftScore(states: WorkflowData[], flags: Partial<FeatureAccess> = {}) {
  const screen = await (
    await renderAtViewport(<Tree req={states[0]} flags={flags} />, PHONE_VIEWPORT)
  ).result;
  await expect.element(page.getByText('a lighthouse at dusk')).toBeVisible();
  await nextLayout();
  const nextCard = () => page.getByTestId('next-card').element().getBoundingClientRect().top;
  const startTop = nextCard();
  const grid = () => document.querySelector('[data-testid=output-grid]')!.getBoundingClientRect();
  const gridHeights = [grid().height];

  let score = 0;
  const add = (entries: PerformanceEntryList) => {
    for (const entry of entries as LayoutShift[]) if (!entry.hadRecentInput) score += entry.value;
  };
  const observer = new PerformanceObserver((list) => add(list.getEntries()));
  observer.observe({ type: 'layout-shift' });

  for (const state of states.slice(1)) {
    await screen.rerender(<Tree req={state} flags={flags} />);
    await nextLayout();
    gridHeights.push(grid().height);
  }
  await nextLayout();
  add(observer.takeRecords());
  observer.disconnect();
  return { score, moved: nextCard() - startTop, gridHeights };
}

describe('a pending queue card on a phone', () => {
  test('one column: outputs landing do not move the card below', async () => {
    const { score, moved } = await shiftScore(landing({ quantity: 4, listed: true }), {
      largerGenerationImages: true,
    });
    expect(moved).toBe(0);
    expect(score).toBeLessThan(0.01);
  });

  test('two columns (the default): outputs landing do not move the card below', async () => {
    const { score, moved } = await shiftScore(landing({ quantity: 4, listed: true }));
    expect(moved).toBe(0);
    expect(score).toBeLessThan(0.01);
  });

  // The header's status badge can change the card's height on its own (it gains a progress bar
  // while running), so these pin the outputs grid rather than the whole card.
  test('the outputs grid is its final height from queued to done', async () => {
    const states = landing({
      quantity: 4,
      listed: true,
      before: ['scheduled', 'processing'],
      after: ['succeeded'],
    });
    const { gridHeights } = await shiftScore(states, { largerGenerationImages: true });
    expect(gridHeights).toHaveLength(states.length);
    expect(new Set(gridHeights).size).toBe(1);
  });

  test('outputs not listed yet: the grid reserves the requested quantity', async () => {
    // Square outputs: until they are listed the card has no output to take an aspect ratio from.
    const states = landing({
      quantity: 4,
      listed: false,
      aspect: 1,
      before: ['scheduled', 'processing'],
      after: ['succeeded'],
    });
    const { gridHeights } = await shiftScore(states, { largerGenerationImages: true });
    expect(gridHeights).toHaveLength(states.length);
    expect(new Set(gridHeights).size).toBe(1);
  });

  test('shows one placeholder per output still to come', async () => {
    await renderAtViewport(
      <Tree
        req={request({
          status: 'processing',
          quantity: 3,
          outputs: [{ landed: true }, null, null],
          aspect: 0.75,
        })}
        flags={{}}
      />,
      PHONE_VIEWPORT
    );
    await expect.element(page.getByText('a lighthouse at dusk')).toBeVisible();
    expect(page.getByTestId('output-placeholder').elements()).toHaveLength(2);
  });

  test('CONTROL: outputs beyond the requested quantity still grow the card, and that shifts', async () => {
    // Quantity 1 and four outputs: nothing could have reserved the other three tiles, so the card
    // below moves. Shows this harness sees the shift the cases above assert is gone.
    const states = [
      request({ status: 'processing', quantity: 1, outputs: null, aspect: 0.75 }),
      request({
        status: 'processing',
        quantity: 1,
        outputs: [{ landed: true }, { landed: true }, { landed: true }, { landed: true }],
        aspect: 0.75,
      }),
    ];
    const { score, moved, gridHeights } = await shiftScore(states, {
      largerGenerationImages: true,
    });
    expect(moved).toBeGreaterThan(0);
    expect(score).toBeGreaterThan(0.05);
    expect(gridHeights[1]).toBeGreaterThan(gridHeights[0]);
  });
});

// Before the orchestrator lists a step's outputs, the card reserves the requested quantity of tiles.
// A square tile changes height when a portrait output takes its place; sized from the request's
// params (the size the server gives the listed outputs), it doesn't. Queued -> done, so the grid
// is measured in every state, from the first one with nothing listed.
describe('outputs not listed yet, with the size in the params (generatorPlaceholderAspect)', () => {
  const portrait = (after: WorkflowStatus[] = ['succeeded']) =>
    landing({
      quantity: 4,
      listed: false,
      aspect: 832 / 1216,
      params: { width: 832, height: 1216 },
      before: ['scheduled', 'processing'],
      after,
    });
  // Processing throughout, from nothing listed to every output landed: the status badge's progress
  // bar (its own ~10 px change, not this one) is there in every state.
  const processing = () => portrait([]).slice(1);

  test('one column: the outputs grid is its final height from queued to done', async () => {
    const states = portrait();
    const { gridHeights } = await shiftScore(states, {
      largerGenerationImages: true,
      generatorPlaceholderAspect: true,
    });
    expect(gridHeights).toHaveLength(states.length);
    expect(new Set(gridHeights).size).toBe(1);
  });

  test('two columns: the outputs grid is its final height from queued to done', async () => {
    const states = portrait();
    const { gridHeights } = await shiftScore(states, { generatorPlaceholderAspect: true });
    expect(gridHeights).toHaveLength(states.length);
    expect(new Set(gridHeights).size).toBe(1);
  });

  // The card below still moves by the status badge row, which appears once outputs are listed
  // (measured 10 px at 390 px; its own change, not the tiles'). Without the params' size it moves
  // by that plus the tiles' growth (measured 174 px).
  test('two columns, the outputs being listed: the card below moves by the badge row only', async () => {
    const { moved } = await shiftScore(processing(), { generatorPlaceholderAspect: true });
    expect(moved).toBeLessThan(12);
  });

  test('CONTROL, flag off: the square tiles grow when the outputs are listed, and that shifts', async () => {
    const { score, moved, gridHeights } = await shiftScore(processing(), {});
    expect(moved).toBeGreaterThan(100);
    expect(score).toBeGreaterThan(0.05);
    expect(gridHeights[1]).toBeGreaterThan(gridHeights[0]);
  });
});

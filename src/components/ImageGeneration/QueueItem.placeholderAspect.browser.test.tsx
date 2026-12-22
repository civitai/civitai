import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import type { WorkflowStatus } from '@civitai/orchestration-client';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { QueueItem } from '~/components/ImageGeneration/QueueItem';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { WorkflowData } from '~/shared/orchestrator/workflow-data';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

// A queued generation whose outputs the orchestrator hasn't listed yet: the card reserves a tile
// per requested output. The tile must be the shape the output will land with (the request's
// params say it), or it changes height when the outputs are listed and every card below it moves.

/** `outputs` null: not listed yet; otherwise listed and not landed, each with `aspect`. */
function request({
  params,
  outputs,
  status = 'scheduled',
}: {
  params: Record<string, unknown>;
  outputs: null | { aspect: number }[];
  status?: WorkflowStatus;
}) {
  return new WorkflowData(
    {
      id: 'wf-queued',
      status,
      createdAt: '2026-12-08T20:47:51.663Z',
      transactions: [],
      tags: [],
      metadata: { params: { workflow: 'txt2img', prompt: 'a lighthouse at dusk', ...params } },
      steps: [
        {
          $type: 'textToImage',
          name: '$0',
          status,
          metadata: {},
          output: (outputs ?? []).map((output, i) => ({
            type: 'image',
            id: `blob-${i}`,
            url: 'https://example.invalid/blob.png',
            available: false,
            aspect: output.aspect,
          })),
        },
      ],
    } as never,
    { domain: { green: false } } as never
  );
}

async function placeholderAspects(req: WorkflowData, flags: Partial<FeatureAccess>) {
  await renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FeatureFlagsProvider flags={flags as FeatureAccess}>
        <IntersectionObserverProvider id={expect.getState().currentTestName ?? 'queue'}>
          <QueueItem id="wf-queued" request={req} />
        </IntersectionObserverProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
  await expect.element(page.getByText('a lighthouse at dusk')).toBeVisible();
  const tiles = page.getByTestId('output-placeholder').elements();
  // The tile's media box, the placeholder's first child, carries the aspect ratio.
  return tiles.map((tile) => {
    // Serialised as "<ratio> / 1".
    const [w, h = '1'] = (tile.firstElementChild as HTMLElement).style.aspectRatio.split('/');
    return Number(w) / Number(h);
  });
}

const PORTRAIT = 832 / 1216;

/** Each tile's aspect ratio against `expected`, to the precision the browser serialises it at. */
function expectAspects(actual: number[], expected: number[]) {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((a, i) => expect(a).toBeCloseTo(expected[i], 4));
}

describe('a queued card with its outputs not listed yet (generatorPlaceholderAspect)', () => {
  test('reserves each tile in the shape the params give the outputs', async () => {
    const aspects = await placeholderAspects(
      request({ params: { quantity: 3, width: 832, height: 1216 }, outputs: null }),
      { generatorPlaceholderAspect: true }
    );
    expectAspects(aspects, [PORTRAIT, PORTRAIT, PORTRAIT]);
  });

  test('a ratio-only request ("16:9") reserves 16:9 tiles', async () => {
    const aspects = await placeholderAspects(
      request({ params: { quantity: 2, aspectRatio: '16:9' }, outputs: null }),
      { generatorPlaceholderAspect: true }
    );
    // "16:9" is sized 512x288, as the server sizes the outputs.
    expectAspects(aspects, [512 / 288, 512 / 288]);
  });

  test('per-image target sizes: each tile takes its own entry', async () => {
    const aspects = await placeholderAspects(
      request({
        params: {
          quantity: 2,
          targetDimensions: [
            { width: 1024, height: 1024 },
            { width: 832, height: 1216 },
          ],
        },
        outputs: null,
      }),
      { generatorPlaceholderAspect: true }
    );
    expectAspects(aspects, [1, PORTRAIT]);
  });

  test('the same tile once the outputs are listed: the shape does not change', async () => {
    const listed = await placeholderAspects(
      request({
        params: { quantity: 3, width: 832, height: 1216 },
        outputs: [{ aspect: 832 / 1216 }, { aspect: 832 / 1216 }, { aspect: 832 / 1216 }],
        status: 'processing',
      }),
      { generatorPlaceholderAspect: true }
    );
    expectAspects(listed, [PORTRAIT, PORTRAIT, PORTRAIT]);
  });

  test('params with no size: square tiles, as before', async () => {
    const aspects = await placeholderAspects(request({ params: { quantity: 2 }, outputs: null }), {
      generatorPlaceholderAspect: true,
    });
    expectAspects(aspects, [1, 1]);
  });

  test('flag off: square tiles whatever the params say (unchanged)', async () => {
    const aspects = await placeholderAspects(
      request({ params: { quantity: 3, width: 832, height: 1216 }, outputs: null }),
      {}
    );
    expectAspects(aspects, [1, 1, 1]);
  });
});

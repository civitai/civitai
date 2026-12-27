import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { QueueItem } from '~/components/ImageGeneration/QueueItem';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { WorkflowData } from '~/shared/orchestrator/workflow-data';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

/** A MiniMax song made in Custom mode keeps a style and lyrics, not a prompt. */
function songRequest(params: Record<string, unknown>) {
  return new WorkflowData(
    {
      id: 'wf-song',
      status: 'succeeded',
      createdAt: '2026-12-08T20:47:51.663Z',
      transactions: [],
      tags: [],
      metadata: { params: { workflow: 'txt2music', ecosystem: 'MiniMaxMusic3', ...params } },
      steps: [
        {
          $type: 'miniMaxMusic3',
          name: '$0',
          status: 'succeeded',
          metadata: {},
          output: [],
        },
      ],
    } as never,
    { domain: { green: false } } as never
  );
}

const renderQueueItem = (request: WorkflowData) =>
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FeatureFlagsProvider flags={{} as FeatureAccess}>
        <IntersectionObserverProvider id="generation-queue">
          <QueueItem id="wf-song" request={request} />
        </IntersectionObserverProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );

describe('a song in the generation queue', () => {
  test('shows its style when it was made from a style and lyrics', async () => {
    renderQueueItem(
      songRequest({
        musicMode: 'custom',
        musicDescription: 'Hard house rave anthem at 145 BPM',
        lyrics: '[Verse]\nGo fetch them',
      })
    );
    await expect.element(page.getByText('Hard house rave anthem at 145 BPM')).toBeVisible();
  });

  test('shows its prompt when it was made from a single prompt', async () => {
    renderQueueItem(songRequest({ musicMode: 'simple', prompt: 'a song about rain' }));
    await expect.element(page.getByText('a song about rain')).toBeVisible();
  });
});

/** A Seed Audio song whose step failed without listing an output, as Seed Audio fails. */
function failedSeedAudioRequest(coverStep?: Record<string, unknown>) {
  return new WorkflowData(
    {
      id: 'wf-song',
      status: 'failed',
      createdAt: '2026-12-22T22:40:41.474Z',
      transactions: [],
      tags: [],
      metadata: { params: { workflow: 'txt2music', ecosystem: 'SeedAudio', prompt: 'neon' } },
      steps: [
        ...(coverStep ? [coverStep] : []),
        { $type: 'seedAudioGen', name: '$1', status: 'failed', metadata: {}, output: [] },
      ],
    } as never,
    { domain: { green: false } } as never
  );
}

describe('a song whose generation failed', () => {
  test('shows the failure where the song would be', async () => {
    renderQueueItem(failedSeedAudioRequest());
    await expect.element(page.getByText('Generation failed')).toBeVisible();
  });

  // The cover is shown once the song fails; it and the failure share one grid, side by side.
  test('shows the failure in the same grid as the cover it made', async () => {
    renderQueueItem(
      failedSeedAudioRequest({
        $type: 'imageGen',
        name: '$0',
        status: 'succeeded',
        metadata: { suppressOutput: true },
        output: [
          {
            type: 'image',
            id: 'cover',
            url: 'https://image.example/cover.jpeg',
            available: true,
            width: 1024,
            height: 1024,
            aspect: 1,
          },
        ],
      })
    );
    await expect.element(page.getByText('Generation failed')).toBeVisible();
    const grids = document.querySelectorAll('[data-testid="output-grid"]');
    expect(grids).toHaveLength(1);
    expect(grids[0].querySelector('img[src*="cover"]')).not.toBeNull();
  });
});

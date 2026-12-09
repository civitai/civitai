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
      <FeatureFlagsProvider flags={{ music: true } as FeatureAccess}>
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
        minimaxMusicMode: 'custom',
        musicDescription: 'Hard house rave anthem at 145 BPM',
        lyrics: '[Verse]\nGo fetch them',
      })
    );
    await expect.element(page.getByText('Hard house rave anthem at 145 BPM')).toBeVisible();
  });

  test('shows its prompt when it was made from a single prompt', async () => {
    renderQueueItem(songRequest({ minimaxMusicMode: 'simple', prompt: 'a song about rain' }));
    await expect.element(page.getByText('a song about rain')).toBeVisible();
  });
});

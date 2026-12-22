import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { QueueItem } from '~/components/ImageGeneration/QueueItem';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { AppProvider } from '~/providers/AppProvider';
import { WorkflowData } from '~/shared/orchestrator/workflow-data';

/** A mature output the owner can unlock, made with the given Buzz debits. */
function lockedMatureRequest(transactions: { accountType: string; amount: number }[]) {
  return new WorkflowData(
    {
      id: 'wf-locked',
      status: 'succeeded',
      createdAt: '2026-12-08T20:47:51.663Z',
      transactions: transactions.map((t) => ({ ...t, type: 'debit' })),
      allowMatureContent: false,
      tags: [],
      metadata: { params: { workflow: 'txt2img', prompt: 'a lake' } },
      steps: [
        {
          $type: 'textToImage',
          name: '$0',
          status: 'succeeded',
          metadata: { params: { prompt: 'a lake' } },
          output: [
            {
              type: 'image',
              id: 'img-1',
              url: 'x',
              available: true,
              nsfwLevel: 'r',
              width: 1,
              height: 1,
            },
          ],
        },
      ],
    } as never,
    { domain: { green: false } } as never
  );
}

const renderQueueItem = (request: WorkflowData) =>
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <AppProvider
        seed={1}
        canIndex={false}
        domain="blue"
        host="civitai.com"
        serverDomains={
          {
            blue: { primary: 'civitai.com', aliases: [] },
            red: { primary: 'civitai.red', aliases: [] },
            green: { primary: 'civitai.green', aliases: [] },
          } as never
        }
        availableOAuthProviders={[]}
        verifiedBot={null}
        isAuthed={false}
        settings={undefined as never}
        liveNow={false}
      >
        <IntersectionObserverProvider id="generation-queue">
          <QueueItem id="wf-locked" request={request} />
        </IntersectionObserverProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>
  );

describe('the unlock gate on a hidden mature output', () => {
  test('says the Blue Buzz comes back when unlocking with Yellow, not that it is refunded', async () => {
    renderQueueItem(lockedMatureRequest([{ accountType: 'blue', amount: 40 }]));
    await expect
      .element(page.getByText("Unlock with yellow Buzz and we'll return the Blue Buzz you spent."))
      .toBeVisible();
    expect(document.body.textContent).not.toContain('will be refunded');
  });

  test("tells a non-member that a membership won't unlock this result", async () => {
    renderQueueItem(lockedMatureRequest([{ accountType: 'blue', amount: 40 }]));
    await expect.element(page.getByText(/but a membership won't unlock this one\./)).toBeVisible();
  });
});

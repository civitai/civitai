import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { GenerationResults } from '~/components/ImageGeneration/GenerationResults';
import { usePrefetchGeneratorQueue } from '~/components/ImageGeneration/utils/generationRequestHooks';
import { AppProvider } from '~/providers/AppProvider';
import { FiltersProvider } from '~/providers/FiltersProvider';
import type { UserContentSettings } from '~/server/schema/user.schema';

/**
 * /generate's LCP is the top queue card: its prompt text or its first output image. Both wait for
 * the Queue's first page, which the Queue used to request only once it mounted (after the viewport
 * measurement, and on a narrow viewport after the panel chunk). These pin the two fixes: the early
 * start (`usePrefetchGeneratorQueue`, which the page calls) sends that request before the Queue
 * mounts, on the exact cache entry the Queue then reads, and the top card's first image loads
 * ahead of the rest.
 */

const QUEUE = 'orchestrator.queryGeneratedImages';
const FILTERS_KEY = 'generation-filters';

const sent: { path: string; input: unknown }[] = [];
const queueRequests = () => sent.filter((call) => call.path === QUEUE);

const image = (id: string) => ({
  type: 'image',
  id,
  url: LOADABLE_IMAGE_DATA_URI,
  available: true,
  // Rated, so the queue shows it rather than holding it for a rating.
  nsfwLevel: 'pg',
  width: 1,
  height: 1,
});
const workflow = (id: string, prompt: string, outputs: string[]) => ({
  id,
  status: 'succeeded',
  tags: ['gen'],
  createdAt: new Date('2026-12-01T00:00:00Z'),
  transactions: [],
  allowMatureContent: true,
  metadata: { params: { prompt } },
  steps: [
    {
      $type: 'textToImage',
      name: '$0',
      status: 'succeeded',
      metadata: { params: { prompt } },
      output: outputs.map(image),
    },
  ],
});
const QUEUE_PAGE = {
  items: [
    workflow('wf-top', 'top card prompt', ['top-1', 'top-2']),
    workflow('wf-next', 'next card prompt', ['next-1', 'next-2']),
  ],
  nextCursor: undefined,
};

const answer = (path: string, input: unknown): unknown => {
  sent.push({ path, input });
  if (path === QUEUE) return QUEUE_PAGE;
  return undefined;
};

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <AppProvider
        settings={{} as UserContentSettings}
        seed={1}
        canIndex={false}
        liveNow={false}
        domain="blue"
        host={window.location.host}
        serverDomains={{
          green: { primary: 'civitai.green', aliases: [] },
          blue: { primary: window.location.host, aliases: [] },
          red: { primary: 'civitai.red', aliases: [] },
        }}
        availableOAuthProviders={[]}
        verifiedBot={null}
        isAuthed
      >
        <FiltersProvider>{children}</FiltersProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>
  );
}

/**
 * A stand-in with the page's shape: something gates the Queue's mount (the viewport measurement,
 * the panel chunk). It pins usePrefetchGeneratorQueue, not the page's own call to it, which no test
 * renders.
 */
function GeneratePage({ prefetch }: { prefetch: boolean }) {
  const [queueMounted, setQueueMounted] = useState(false);
  return (
    <>
      {prefetch && <Prefetch />}
      <button type="button" onClick={() => setQueueMounted(true)}>
        Mount queue
      </button>
      {queueMounted && <GenerationResults view="queue" />}
    </>
  );
}
function Prefetch() {
  usePrefetchGeneratorQueue();
  return null;
}

beforeEach(() => {
  sent.length = 0;
  // Every stored filter that feeds the input set, each to a value no default produces, so a
  // prefetch that ignored any one of them would land on a different cache entry.
  localStorage.setItem(
    FILTERS_KEY,
    JSON.stringify({
      sort: 'Oldest',
      tags: ['stored-tag'],
      baseModel: 'StoredBaseModel',
      processType: 'StoredProcess',
      excludeFailed: true,
    })
  );
});
afterEach(() => localStorage.removeItem(FILTERS_KEY));

describe('/generate queue first page', () => {
  test('is requested before the Queue mounts, and the Queue reads it without a second request', async () => {
    renderWithProviders(
      <Shell>
        <GeneratePage prefetch />
      </Shell>,
      { user: { id: 1 } }
    );

    await expect.poll(() => queueRequests().length).toBe(1);
    // The stored filters reached the request: it is the viewer's queue, not a default one.
    expect(queueRequests()[0].input).toMatchObject({
      excludeAppWorkflows: true,
      ascending: true,
      excludeFailed: true,
      tags: expect.arrayContaining(['stored-tag', 'StoredBaseModel', 'StoredProcess']),
    });

    await page.getByRole('button', { name: 'Mount queue' }).click();
    await expect.element(page.getByText('top card prompt')).toBeVisible();
    expect(queueRequests()).toHaveLength(1);
  });

  // Control: without the early start nothing is sent until the Queue mounts, and the Queue's own
  // request is seen by the same counter.
  test('control: without the early start, the request waits for the Queue', async () => {
    renderWithProviders(
      <Shell>
        <GeneratePage prefetch={false} />
      </Shell>,
      { user: { id: 1 } }
    );

    await expect.element(page.getByRole('button', { name: 'Mount queue' })).toBeVisible();
    expect(queueRequests()).toHaveLength(0);

    await page.getByRole('button', { name: 'Mount queue' }).click();
    await expect.element(page.getByText('top card prompt')).toBeVisible();
    expect(queueRequests()).toHaveLength(1);
  });

  test("loads only the top card's first image eagerly and at high priority", async () => {
    renderWithProviders(
      <Shell>
        <GenerationResults view="queue" />
      </Shell>,
      { user: { id: 1 } }
    );
    await expect.element(page.getByText('next card prompt')).toBeVisible();

    const img = (blobId: string) => {
      const card = document.querySelectorAll<HTMLElement>('[id^="wf-"]');
      const byCard = { 'top-1': 0, 'top-2': 0, 'next-1': 1, 'next-2': 1 } as const;
      const index = { 'top-1': 0, 'top-2': 1, 'next-1': 0, 'next-2': 1 } as const;
      const key = blobId as keyof typeof byCard;
      return card[byCard[key]].querySelectorAll('img')[index[key]];
    };
    // Positive control: all four outputs rendered as images, so a missing attribute below is the
    // attribute's absence, not a missing element.
    for (const id of ['top-1', 'top-2', 'next-1', 'next-2']) expect(img(id)).toBeTruthy();

    expect(img('top-1').getAttribute('fetchpriority')).toBe('high');
    expect(img('top-1').getAttribute('loading')).toBe('eager');
    for (const id of ['top-2', 'next-1', 'next-2']) {
      expect(img(id).getAttribute('fetchpriority'), id).toBeNull();
      expect(img(id).getAttribute('loading'), id).not.toBe('eager');
    }
  });
});

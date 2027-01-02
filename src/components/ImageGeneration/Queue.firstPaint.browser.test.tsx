import { useState } from 'react';
import superjson from 'superjson';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { GenerationResults } from '~/components/ImageGeneration/GenerationResults';
import { usePrefetchGeneratorQueue } from '~/components/ImageGeneration/utils/generationRequestHooks';
import {
  GENERATOR_QUEUE_EARLY_GLOBAL,
  generatorQueueEarlyScript,
} from '~/components/ImageGeneration/utils/generatorQueueEarly';
import { AppProvider } from '~/providers/AppProvider';
import { pickServerWriteSerialize } from '~/shared/utils/trpc-union-transformer';
import { FiltersProvider } from '~/providers/FiltersProvider';
import type { UserContentSettings } from '~/server/schema/user.schema';

/**
 * /generate's LCP is the top queue card (prompt text or first output image), and both wait for
 * the Queue's first page. These tests pin that usePrefetchGeneratorQueue sends the request before
 * the Queue mounts, on the cache entry the Queue reads, and that only the top card's first image
 * loads eagerly at high priority.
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
      baseModel: 'Flux.1 D',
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
      tags: expect.arrayContaining(['stored-tag', 'Flux.1 D', 'StoredProcess']),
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

/**
 * Behind `generatorQueueEarly`, /generate's document starts the queue's first page from an inline
 * script before the app's bundles load. These run the script the document renders, with only
 * `fetch` (the network) scripted, then mount the page's real hook and Queue.
 */
describe('/generate queue first page from the document script', () => {
  const QUEUE_URL = '/api/trpc/orchestrator.queryGeneratedImages?';
  const earlyFetches = () =>
    fetchSpy.mock.calls.filter(([url]) => String(url).startsWith(QUEUE_URL));
  const earlyInput = (url: unknown) =>
    superjson.deserialize(
      JSON.parse(new URL(String(url), location.origin).searchParams.get('input') ?? 'null')
    );
  let fetchSpy: MockInstance<typeof fetch>;

  /** Answers the script's request the way the server does: `{ result: { data } }`, superjson unless `encode` says otherwise. */
  const serverAnswer = (
    status = 200,
    data: unknown = QUEUE_PAGE,
    encode: (data: unknown) => unknown = superjson.serialize
  ) =>
    vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        status === 200
          ? Response.json({ result: { data: encode(data) } })
          : new Response('{}', { status })
      );
  const runDocumentScript = () => new Function(generatorQueueEarlyScript())();

  beforeEach(() => {
    // A viewer who never changed the filters: the only case the script serves.
    localStorage.removeItem(FILTERS_KEY);
    delete window[GENERATOR_QUEUE_EARLY_GLOBAL];
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete window[GENERATOR_QUEUE_EARLY_GLOBAL];
    document.head.querySelectorAll('link[rel="preload"]').forEach((link) => link.remove());
  });

  test('the Queue renders the early answer and the app sends no queue request of its own', async () => {
    fetchSpy = serverAnswer();
    runDocumentScript();
    expect(earlyFetches()).toHaveLength(1);

    renderWithProviders(
      <Shell>
        <GeneratePage prefetch />
      </Shell>,
      { user: { id: 1 } }
    );
    await page.getByRole('button', { name: 'Mount queue' }).click();
    await expect.element(page.getByText('top card prompt')).toBeVisible();
    expect(queueRequests()).toHaveLength(0);
    expect(earlyFetches()).toHaveLength(1);
  });

  test('sends the input the app would send for the same viewer', async () => {
    fetchSpy = serverAnswer();
    runDocumentScript();
    // What the app's own client sends for this viewer's first page (the control path).
    delete window[GENERATOR_QUEUE_EARLY_GLOBAL];
    renderWithProviders(
      <Shell>
        <GeneratePage prefetch />
      </Shell>,
      { user: { id: 1 } }
    );
    await expect.poll(() => queueRequests().length).toBe(1);

    // `authed` is added by the app's first link, which the scripted network replaces.
    expect(earlyInput(earlyFetches()[0][0])).toEqual({
      ...(queueRequests()[0].input as object),
      authed: true,
    });
  });

  test('with stored filters other than the defaults, sends nothing and the app sends its own', async () => {
    localStorage.setItem(FILTERS_KEY, JSON.stringify({ sort: 'Newest', excludeFailed: true }));
    fetchSpy = serverAnswer();
    runDocumentScript();
    expect(earlyFetches()).toHaveLength(0);

    renderWithProviders(
      <Shell>
        <GeneratePage prefetch />
      </Shell>,
      { user: { id: 1 } }
    );
    await page.getByRole('button', { name: 'Mount queue' }).click();
    await expect.element(page.getByText('top card prompt')).toBeVisible();
    expect(queueRequests()).toHaveLength(1);
  });

  test('the page clears the early request even when it does not adopt it', async () => {
    fetchSpy = serverAnswer();
    runDocumentScript();
    expect(window[GENERATOR_QUEUE_EARLY_GLOBAL]).toBeDefined();

    // No viewer: the hook adopts nothing, and must still leave no request for a later visit.
    renderWithProviders(
      <Shell>
        <GeneratePage prefetch />
      </Shell>
    );
    await expect.element(page.getByRole('button', { name: 'Mount queue' })).toBeVisible();
    await expect.poll(() => window[GENERATOR_QUEUE_EARLY_GLOBAL]).toBeUndefined();
    expect(queueRequests()).toHaveLength(0);
  });

  test('a 2xx answer that is not a queue page is not adopted: the app sends its own', async () => {
    fetchSpy = serverAnswer(200, { notAPage: true });
    runDocumentScript();

    renderWithProviders(
      <Shell>
        <GeneratePage prefetch />
      </Shell>,
      { user: { id: 1 } }
    );
    await page.getByRole('button', { name: 'Mount queue' }).click();
    await expect.element(page.getByText('top card prompt')).toBeVisible();
    expect(earlyFetches()).toHaveLength(1);
    expect(queueRequests()).toHaveLength(1);
  });

  /**
   * 🔴 The seam `generatorQueueImagePreload` rests on: a preload is only worth its bytes when the
   * `<img>` the Queue renders asks for the same URL, with no `srcset` to choose another. Each side
   * builds its URL on its own (the document script from the raw answer, the card through
   * `GeneratedImageOutput` → `EdgeMedia2` → `resolveEdgeImageUrl`), so this pins one to the other.
   */
  // Both of the server's answer encodings: superjson, and the string its devalue writer produces
  // for a web bundle that can decode it.
  test.each([
    { wire: 'superjson', encode: (data: unknown) => superjson.serialize(data) },
    { wire: 'devalue', encode: (data: unknown) => pickServerWriteSerialize(true)(data) },
  ])(
    "with the image preload ($wire), preloads exactly the URLs the top card's images request",
    async ({ encode }) => {
      const at = (path: string) => `${location.origin}/__queue-preload/${path}`;
      const output = (id: string, extra: Record<string, unknown>) => ({
        ...image(id),
        url: at(`${id}/original.png`),
        ...extra,
      });
      const top = workflow('wf-top', 'top card prompt', []);
      top.steps[0].output = [
        output('p1', { previewUrl: at('p1/preview.webp') }),
        output('p2', { previewUrl: null }),
        // Shown on this domain (the request allows mature content), but the script cannot know that.
        output('p3', { previewUrl: at('p3/preview.webp'), nsfwLevel: 'r' }),
      ] as never;
      const next = workflow('wf-next', 'next card prompt', []);
      next.steps[0].output = [output('n1', { previewUrl: at('n1/preview.webp') })] as never;
      fetchSpy = serverAnswer(200, { items: [top, next], nextCursor: undefined }, encode);
      new Function(generatorQueueEarlyScript({ imagePreload: true }))();

      await expect
        .poll(() => document.head.querySelectorAll('link[rel="preload"][as="image"]').length)
        .toBe(2);
      const preloads = Array.from(
        document.head.querySelectorAll<HTMLLinkElement>('link[rel="preload"][as="image"]')
      );
      const hrefs = preloads.map((link) => link.getAttribute('href'));
      expect(hrefs).toEqual([at('p1/preview.webp'), at('p2/original.png')]);

      renderWithProviders(
        <Shell>
          <GeneratePage prefetch />
        </Shell>,
        { user: { id: 1 } }
      );
      await page.getByRole('button', { name: 'Mount queue' }).click();
      await expect.element(page.getByText('top card prompt')).toBeVisible();
      const topCard = document.querySelector<HTMLElement>('#wf-top');
      await expect.poll(() => topCard?.querySelectorAll('img').length).toBe(3);
      const imgs = Array.from(topCard?.querySelectorAll('img') ?? []);

      // The first preload, at high priority, is the top card's first image: the LCP candidate.
      expect(preloads[0].getAttribute('fetchpriority')).toBe('high');
      expect(imgs[0].getAttribute('src')).toBe(hrefs[0]);
      // Every preloaded URL is an `<img>`'s own request, byte for byte, with no srcset to pick another.
      for (const href of hrefs) {
        const img = imgs.find((el) => el.getAttribute('src') === href);
        expect(img, String(href)).toBeDefined();
        expect(img?.getAttribute('srcset'), String(href)).toBeNull();
      }
      expect(imgs.map((el) => el.getAttribute('src'))).toEqual([
        at('p1/preview.webp'),
        at('p2/original.png'),
        at('p3/preview.webp'),
      ]);
    }
  );

  test('when the early request fails, the app sends its own once and the Queue renders it', async () => {
    fetchSpy = serverAnswer(500);
    runDocumentScript();

    renderWithProviders(
      <Shell>
        <GeneratePage prefetch />
      </Shell>,
      { user: { id: 1 } }
    );
    await page.getByRole('button', { name: 'Mount queue' }).click();
    await expect.element(page.getByText('top card prompt')).toBeVisible();
    expect(earlyFetches()).toHaveLength(1);
    expect(queueRequests()).toHaveLength(1);
  });
});

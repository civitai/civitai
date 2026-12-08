import { act, type ReactNode } from 'react';
import { describe, expect, test, vi, beforeEach, onTestFinished } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { setMediaDragData } from '~/components/EdgeMedia/media-drag-data';
import type * as TrpcModule from '~/utils/trpc';
import type * as ResourceResidencyModule from '~/components/ResourceLoad/ResourceResidency';

// The panel uses a bare Zustand hook and two independently gated tRPC queries.
// Keep those dependencies controlled while exercising both render and local-file paths.
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof TrpcModule>();
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return {
    ...actual,
    trpc: makeTrpcProxy({
      'generation.getGenerationData': { useQuery: vi.fn() },
      'generation.resolveImageMeta': { useQuery: vi.fn() },
    }),
  };
});

vi.mock('~/store/metadata-extraction.store', () => ({
  useMetadataExtractionStore: vi.fn(),
}));

vi.mock('~/components/EdgeMedia/EdgeVideo', () => ({
  EdgeVideo: ({ src }: { src: string }) => <div data-testid="edge-video" data-src={src} />,
}));

// The panel tests resource rendering; residency needs session and network context.
vi.mock('~/components/ResourceLoad/ResourceResidency', async (importOriginal) => ({
  ...(await importOriginal<typeof ResourceResidencyModule>()),
  ResidencyBatchProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('./ResourceItemContent', () => ({
  ResourceItemContent: ({ resource, actions }: { resource: { id: number }; actions: any }) => (
    <div data-testid="resource-item" data-resource-id={resource.id}>
      {actions}
    </div>
  ),
}));

import { MetadataExtractionPanel } from '~/components/generation_v2/inputs/MetadataExtractionPanel';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { trpc } from '~/utils/trpc';
import { useMetadataExtractionStore } from '~/store/metadata-extraction.store';

const getGenerationDataMock = vi.mocked(trpc.generation.getGenerationData.useQuery);
const resolveImageMetaMock = vi.mocked(trpc.generation.resolveImageMeta.useQuery);
const storeMock = vi.mocked(useMetadataExtractionStore);

// tRPC UseQueryResult is large; the component reads only data + isFetching.
const queryResult = (over: Partial<{ data: unknown; isFetching: boolean }> = {}) =>
  ({ data: undefined, isFetching: false, ...over } as any);

// Full controlled store state (every field + action). Override per test.
const makeStore = (over: Partial<Record<string, unknown>> = {}) =>
  ({
    metadata: undefined,
    resolvedResources: [],
    params: undefined,
    fileUrl: undefined,
    isVideo: false,
    isExtracting: false,
    isResolving: false,
    setMetadata: vi.fn(),
    setResolved: vi.fn(),
    setFileUrl: vi.fn(),
    setIsVideo: vi.fn(),
    setIsExtracting: vi.fn(),
    setIsResolving: vi.fn(),
    clear: vi.fn(),
    ...over,
  } as any);

function makePreviewStore() {
  return makeStore({ fileUrl: 'blob:video-preview' });
}

async function videoFixture(name: string) {
  const url = new URL(`../../../utils/metadata/__tests__/fixtures/video/${name}`, import.meta.url);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load video fixture ${name}`);
  return response.arrayBuffer();
}

async function selectFile(file: File) {
  let input: HTMLInputElement | null = null;
  await vi.waitFor(() => {
    input = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
  });
  Object.defineProperty(input!, 'files', { configurable: true, value: [file] });
  input!.dispatchEvent(new Event('change', { bubbles: true }));
}

async function dropLink(
  dataTransfer: DataTransfer,
  { user, flags }: { user?: { id: number }; flags?: Partial<FeatureAccess> } = {}
) {
  // The real provider, given the page's flags, as `_app` mounts it.
  const panel = flags ? (
    <FeatureFlagsProvider flags={flags as FeatureAccess}>
      <MetadataExtractionPanel />
    </FeatureFlagsProvider>
  ) : (
    <MetadataExtractionPanel />
  );
  await renderWithProviders(panel, user ? { user } : {});
  page
    .getByText('Drop an image or video here or click to select')
    .element()
    .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
}

describe('MetadataExtractionPanel (store + multi-query / tRPC-backed)', () => {
  beforeEach(() => {
    getGenerationDataMock.mockReset();
    resolveImageMetaMock.mockReset();
    storeMock.mockReset();
    getGenerationDataMock.mockReturnValue(queryResult());
    resolveImageMetaMock.mockReturnValue(queryResult());
    storeMock.mockReturnValue(makeStore());
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:video-preview'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
  });

  test('empty store: renders the dropzone prompt; BOTH queries disabled', async () => {
    renderWithProviders(<MetadataExtractionPanel />);

    // Empty state (no fileUrl) renders the idle dropzone copy.
    await expect
      .element(page.getByText('Drop an image or video here or click to select'))
      .toBeInTheDocument();

    const accept = document.querySelector<HTMLInputElement>('input[type="file"]')?.accept;
    expect(accept).toContain('video/mp4');
    expect(accept).toContain('video/webm');

    // Hooks always run, but both are gated off in a bare render:
    //  - getGenerationData: enabled = !!droppedMedia = false
    //  - resolveImageMeta:  enabled = hasMetadata && !droppedMedia = false (no metadata)
    const [, serverOpts] = getGenerationDataMock.mock.calls.at(-1)!;
    const [, resolveOpts] = resolveImageMetaMock.mock.calls.at(-1)!;
    expect((serverOpts as any).enabled).toBe(false);
    expect((resolveOpts as any).enabled).toBe(false);
  });

  test.each([
    ['MP4', 'video/mp4', 'core-faststart.mp4'],
    ['WebM', 'video/webm', 'core.webm'],
  ])(
    'accepts a local %s, previews it with an object URL, and stores parsed metadata',
    async (_label, type, name) => {
      const store = makePreviewStore();
      storeMock.mockReturnValue(store);

      renderWithProviders(<MetadataExtractionPanel />);
      const file = new File([await videoFixture(name)], name, { type });
      await selectFile(file);

      await vi.waitFor(() =>
        expect(store.setMetadata).toHaveBeenCalledWith(
          expect.objectContaining({
            prompt: expect.stringContaining('a red fox running through snow'),
            seed: 424242,
          })
        )
      );
      expect(store.setIsVideo).toHaveBeenCalledWith(true);
      await vi.waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledWith(file));
      await vi.waitFor(() =>
        expect(document.querySelector('video')).toHaveAttribute('src', 'blob:video-preview')
      );
      const closeButton = document.querySelector<HTMLButtonElement>('button');
      expect(closeButton).not.toBeNull();
      closeButton!.click();
      await vi.waitFor(() =>
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:video-preview')
      );
    }
  );

  test('missing local video metadata is nonfatal and writes an empty result', async () => {
    const store = makePreviewStore();
    storeMock.mockReturnValue(store);
    renderWithProviders(<MetadataExtractionPanel />);

    const file = new File([new Uint8Array([1])], 'empty.webm', { type: 'video/webm' });
    await selectFile(file);

    await vi.waitFor(() => expect(store.setMetadata).toHaveBeenCalledWith({}));
    expect(store.setIsExtracting).toHaveBeenCalledWith(false);
    await expect
      .element(page.getByText('No generation metadata found in this image or video.'))
      .toBeInTheDocument();
  });

  test('keeps the latest file when the first file finishes being identified last', async () => {
    storeMock.mockReturnValue(makePreviewStore());
    await renderWithProviders(<MetadataExtractionPanel />);
    const first = new File(['12345678'], 'first.png', { type: 'image/png' });
    const header = first.slice(0, 8);
    const read = Promise.withResolvers<ArrayBuffer>();
    const readHeader = vi.spyOn(header, 'arrayBuffer').mockReturnValue(read.promise);
    vi.spyOn(first, 'slice').mockReturnValue(header);
    await selectFile(first);
    await vi.waitFor(() => expect(readHeader).toHaveBeenCalled());

    const latest = new File(['video'], 'latest.mp4', { type: 'video/mp4' });
    await selectFile(latest);
    await vi.waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledWith(latest));
    await act(async () => read.resolve(new ArrayBuffer(8)));
    expect(document.querySelector('video')).toBeInTheDocument();
  });

  test('uses the stored metadata and preview URL when a site video is dropped', async () => {
    const store = makeStore();
    storeMock.mockReturnValue(store);
    const url = 'https://example.test/site-video.mp4';
    const transfer = new DataTransfer();
    setMediaDragData(transfer, { url, mediaId: 42, type: 'video' });
    await dropLink(transfer);

    await vi.waitFor(() =>
      expect(getGenerationDataMock).toHaveBeenCalledWith(
        { id: 42, type: 'video', withPreview: true },
        expect.objectContaining({ enabled: true })
      )
    );
    expect(store.setIsVideo).toHaveBeenCalledWith(true);
    expect(store.setFileUrl).toHaveBeenCalledWith(url);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  // Access policy: civitai/civitai#11617 (generationDataRequiresLogin)
  // `generationDataRequiresLogin` on: a dropped site video's generation data is for signed-in
  // viewers only, so a signed-out viewer gets the sign-in prompt and no request.
  test('flag on, signed out: a dropped site video shows the sign-in prompt and sends nothing', async () => {
    const transfer = new DataTransfer();
    setMediaDragData(transfer, { url: 'https://example.test/v.mp4', mediaId: 43, type: 'video' });
    await dropLink(transfer, { flags: { generationDataRequiresLogin: true } });

    await expect.element(page.getByText('Sign in to see generation data')).toBeInTheDocument();
    expect(getGenerationDataMock).toHaveBeenCalledWith(
      { id: 43, type: 'video', withPreview: true },
      expect.objectContaining({ enabled: false })
    );
    expect(
      getGenerationDataMock.mock.calls.some(
        ([input, opts]) => (input as { id?: number }).id === 43 && opts?.enabled === true
      )
    ).toBe(false);
    expect(
      page.getByText('No generation metadata found in this image or video.').query()
    ).toBeNull();
  });

  test('flag on, signed in: a dropped site video is fetched as before', async () => {
    const transfer = new DataTransfer();
    setMediaDragData(transfer, { url: 'https://example.test/v.mp4', mediaId: 44, type: 'video' });
    await dropLink(transfer, { user: { id: 7 }, flags: { generationDataRequiresLogin: true } });

    await vi.waitFor(() =>
      expect(getGenerationDataMock).toHaveBeenCalledWith(
        { id: 44, type: 'video', withPreview: true },
        expect.objectContaining({ enabled: true })
      )
    );
    expect(page.getByText('Sign in to see generation data').query()).toBeNull();
  });

  test.each([
    {
      source: 'MIME type',
      type: 'video/mp4; codecs=avc1',
      fixture: 'core-faststart.mp4',
      extension: 'mp4',
    },
    { source: 'MP4 header', type: '', fixture: 'core-faststart.mp4', extension: 'mp4' },
    {
      source: 'WebM header',
      type: 'application/octet-stream',
      fixture: 'core.webm',
      extension: 'webm',
    },
  ])(
    'parses and names a dropped external video using its $source',
    async ({ type, fixture, extension }) => {
      const url = 'https://example.test/media';
      const store = makeStore();
      storeMock.mockReturnValue(store);
      const bytes = await videoFixture(fixture);
      const fetchSpy = vi
        .spyOn(window, 'fetch')
        .mockResolvedValueOnce(
          new Response(bytes, { headers: type ? { 'Content-Type': type } : {} })
        );
      onTestFinished(() => fetchSpy.mockRestore());
      const transfer = new DataTransfer();
      transfer.setData('text/uri-list', url);
      await dropLink(transfer);

      expect(fetchSpy.mock.calls[0]?.[0]).toBe(url);
      await vi.waitFor(() =>
        expect(URL.createObjectURL).toHaveBeenCalledWith(
          expect.objectContaining({ name: `media.${extension}` })
        )
      );
      await vi.waitFor(() =>
        expect(store.setMetadata).toHaveBeenCalledWith(expect.objectContaining({ seed: 424242 }))
      );
    }
  );

  test.each(['declared', 'streamed'] as const)(
    'rejects a URL over the 50 MB limit by its %s size',
    async (size) => {
      const chunk = new Uint8Array(1024 ** 2);
      let chunksSent = 0;
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (chunksSent === 52) return controller.close();
            chunksSent++;
            controller.enqueue(chunk);
          },
          cancel,
        },
        { highWaterMark: 0 }
      );
      const headers = new Headers({ 'Content-Type': 'video/mp4' });
      if (size === 'declared') headers.set('Content-Length', String(50 * chunk.byteLength + 1));
      const fetchSpy = vi
        .spyOn(window, 'fetch')
        .mockResolvedValueOnce(new Response(body, { headers }));
      onTestFinished(() => fetchSpy.mockRestore());

      const transfer = new DataTransfer();
      transfer.setData('text/uri-list', 'https://example.test/large-video');
      await dropLink(transfer);

      await expect.element(page.getByRole('alert')).toHaveTextContent('50 MB');
      expect(cancel).toHaveBeenCalled();
      expect(chunksSent).toBe(size === 'declared' ? 0 : 51);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    }
  );

  test('store.metadata present ENABLES resolveImageMeta and passes the metadata as query arg', async () => {
    const metadata = { prompt: 'a cat', steps: 20 };
    storeMock.mockReturnValue(makeStore({ metadata }));

    renderWithProviders(<MetadataExtractionPanel />);

    // The Prompt card renders from store.metadata.prompt — proves the metadata
    // branch mounted. Use exact match: 'a cat' also appears as a substring in the
    // raw-JSON <pre> dump, so a loose query is a strict-mode collision.
    await expect.element(page.getByText('a cat', { exact: true })).toBeInTheDocument();

    // resolveImageMeta is now enabled (hasMetadata true, no droppedMedia) and
    // receives the store metadata (comfy stripped — none here) as its query arg.
    const [args, opts] = resolveImageMetaMock.mock.calls.at(-1)!;
    expect((opts as any).enabled).toBe(true);
    expect((args as any).metadata).toEqual(metadata);
    // getGenerationData stays disabled (no on-site drop).
    const [, serverOpts] = getGenerationDataMock.mock.calls.at(-1)!;
    expect((serverOpts as any).enabled).toBe(false);
  });

  test('resolveImageMeta query arg strips the large `comfy` field', async () => {
    // The component drops `metadata.comfy` before sending (431 header-size guard).
    storeMock.mockReturnValue(makeStore({ metadata: { prompt: 'hi', comfy: { huge: 'graph' } } }));

    renderWithProviders(<MetadataExtractionPanel />);
    // Exact match: 'hi' also appears inside the raw-JSON <pre> dump.
    await expect.element(page.getByText('hi', { exact: true })).toBeInTheDocument();

    const [args] = resolveImageMetaMock.mock.calls.at(-1)!;
    expect((args as any).metadata).toEqual({ prompt: 'hi' });
    expect((args as any).metadata.comfy).toBeUndefined();
  });

  test('store.isExtracting drives the "Extracting metadata..." loader', async () => {
    storeMock.mockReturnValue(makeStore({ isExtracting: true }));

    renderWithProviders(<MetadataExtractionPanel />);

    await expect
      .element(page.getByText('Extracting metadata...', { exact: true }))
      .toBeInTheDocument();
  });

  test('store.resolvedResources render the Resources card', async () => {
    // RENDER branch only: resolvedResources (store-held, normally written by the
    // resolved->store sync effect — that sync is pinned separately below) drive
    // the "Resources (N)" card. We set the store directly so the count +
    // per-resource mapping (via the thin ResourceItemContent) are pinned.
    storeMock.mockReturnValue(
      makeStore({
        metadata: { prompt: 'p' },
        resolvedResources: [
          { id: 101, model: { type: 'Checkpoint' }, baseModel: 'SD1' },
          { id: 202, model: { type: 'LORA' }, baseModel: 'SD1' },
        ],
      })
    );
    resolveImageMetaMock.mockReturnValue(
      queryResult({ data: { resources: [{ id: 101 }, { id: 202 }], params: {} } })
    );

    renderWithProviders(<MetadataExtractionPanel />);

    // Header reflects the store's resolvedResources length.
    await expect.element(page.getByText('Resources (2)')).toBeInTheDocument();
    // Both resources mapped through the (stubbed) ResourceItemContent.
    const items = page.getByTestId('resource-item');
    await expect.element(items.first()).toBeInTheDocument();
    await expect.element(page.getByText('Use selected')).toBeInTheDocument(); // >1 resource
  });

  test('resolveImageMeta `isFetching` drives the "Resolving resources..." loader', async () => {
    // hasMetadata true + isFetching true + client path (no droppedMedia) => the
    // inline resolving loader shows.
    storeMock.mockReturnValue(makeStore({ metadata: { prompt: 'p' } }));
    resolveImageMetaMock.mockReturnValue(queryResult({ isFetching: true }));

    renderWithProviders(<MetadataExtractionPanel />);

    await expect
      .element(page.getByText('Resolving resources...', { exact: true }))
      .toBeInTheDocument();
  });

  test('resolveImageMeta data syncs into the store via setResolved', async () => {
    // The resolved->store sync EFFECT (not just render): when resolveImageMeta
    // returns data on the client path (no droppedMedia), the component pushes
    // resolved.resources/params into the store via setResolved. We assert the
    // store action fires with the query's resources/params.
    const store = makeStore({ metadata: { prompt: 'p' } }); // non-empty -> query enabled
    storeMock.mockReturnValue(store);
    const resources = [{ id: 101 }, { id: 202 }];
    const params = { steps: 20 };
    resolveImageMetaMock.mockReturnValue(queryResult({ data: { resources, params } }));

    renderWithProviders(<MetadataExtractionPanel />);

    await vi.waitFor(() => expect(store.setResolved).toHaveBeenCalledWith(resources, params));

    // The useQuery mock returns `data` regardless of `enabled`, so the sync
    // above would also fire on a wrongly-disabled query. Pin that the query is
    // actually enabled here (metadata non-empty) so the positive path proves
    // production would run it too.
    const [, opts] = resolveImageMetaMock.mock.calls.at(-1)!;
    expect((opts as any).enabled).toBe(true);
  });

  test('store.metadata renders the raw Extracted Metadata JSON card', async () => {
    storeMock.mockReturnValue(makeStore({ metadata: { prompt: 'a cat', steps: 20 } }));

    renderWithProviders(<MetadataExtractionPanel />);

    await expect.element(page.getByText('Extracted Metadata')).toBeInTheDocument();
    // The JSON dump contains the metadata serialized — pin a key from it.
    await expect.element(page.getByText(/"steps": 20/)).toBeInTheDocument();
  });
});

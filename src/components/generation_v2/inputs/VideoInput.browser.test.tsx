import { afterEach, describe, expect, test, vi, beforeEach } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import type * as AuthHelpers from '~/utils/auth-helpers';
import type * as ConsumerBlobUpload from '~/utils/consumer-blob-upload';
import type * as SessionProviderModule from '~/providers/SessionProvider';

// =============================================================================
// tRPC MOCK PATTERN — the reusable template for data-driven component tests
// =============================================================================
//
// VideoInput is the FIRST data-driven (tRPC-backed) generation input we test.
// The component-setup scaffold deliberately does NOT wire a tRPC provider; a
// real `trpc.*.useQuery` would try to reach a QueryClient/transport that isn't
// there. Instead we replace the `trpc` proxy module with a vi.fn()-backed stub
// and drive each test's loading / success / error / gated state by hand.
//
// HOW TO COPY THIS FOR THE NEXT DATA-DRIVEN INPUT:
//   1. vi.mock('~/utils/trpc', ...) with EVERY `trpc.*` the component-under-test
//      accesses — procedures AND `useUtils()`/`useContext()`/`.useMutation()`.
//      An uncovered access is silently `undefined` here but THROWS in the real
//      app, so grep the component for `trpc.` and cover all of it. Keep it
//      minimal — VideoInput calls exactly `trpc.orchestrator.getVideoMetadata.useQuery`.
//   2. vi.mock must be HOISTED above imports (Vitest hoists vi.mock calls, but
//      the factory must be self-contained — it may NOT reference outer-scope
//      vars that aren't hoisted, hence we build the object inline).
//   3. Import the mocked `trpc` AFTER the vi.mock call, then per-test:
//        vi.mocked(trpc.orchestrator.getVideoMetadata.useQuery)
//          .mockReturnValue({ data, isLoading, error } as any)
//      The `as any` keeps us from re-declaring tRPC's full UseQueryResult.
//   4. Reset mocks in beforeEach so call-arg assertions (the `enabled` gating
//      checks below) see only the current render's calls. NOTE: `useQuery` is
//      called multiple times per render (re-renders), so reading `.mock.calls
//      .at(-1)` is only safe when the asserted option is render-STABLE (here
//      `enabled` derives from the url, so it's identical across calls). If a
//      component's query options change across re-renders, assert across all
//      calls instead of the last.
//   5. Feed `data` shaped like the procedure's REAL output (don't under-specify
//      — the `as any` won't catch a missing/typo'd field). See `queryResult`.
//
// We also mock two NON-tRPC modules that would otherwise block rendering in
// browser mode (each justified inline):
//   - `~/utils/media-preprocessors` (getVideoData): the real impl creates a
//     <video> element and waits on loadeddata/loadedmetadata that never fire in
//     test (no real media) -> a 10s timeout reject. We stub it to resolve fast
//     with deterministic dimensions so the success-path effect can run.
//   - `~/components/EdgeMedia/EdgeVideo` (EdgeVideo): heavy dep tree (scroll-area
//     context, dialog store, edge-url, scss). When a video URL is present the
//     preview renders it; a thin stub keeps the test about VideoInput's own
//     data-driven render (the FPS/dimension/error overlays), not EdgeVideo.
// isOrchestratorUrl is a PURE url-regex util (no deps) — we drive it with real
// orchestrator vs non-orchestrator URLs rather than mocking it, so the
// enabled-gating teeth exercise the actual gate.
//
// NOTE: we do NOT mock Mantine here. The no-video branch renders a real
// @mantine/dropzone — which used to crash in browser mode via a second React
// copy on a cold optimizeDeps cache. That's fixed at the scaffold level by
// `resolve.dedupe: ['react','react-dom']` (vitest.config.mts, component
// project), so future data-driven tests don't need to stub Mantine components.

vi.mock('~/utils/trpc', () => ({
  trpc: {
    orchestrator: {
      getVideoMetadata: {
        useQuery: vi.fn(),
      },
    },
  },
}));

const auth = vi.hoisted(() => ({
  currentUser: { id: 1 } as { id: number } | null,
  openLoginPopup: vi.fn(),
  uploadConsumerBlob: vi.fn(),
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => auth.currentUser }));

// Outside a provider useSession reports 'loading'; resolved here from the mocked user.
vi.mock('~/providers/SessionProvider', async (orig) => ({
  ...(await orig<typeof SessionProviderModule>()),
  useSession: () => ({
    data: undefined,
    status: auth.currentUser ? 'authenticated' : 'unauthenticated',
    update: async () => null,
  }),
}));
vi.mock('~/utils/auth-helpers', async (orig) => ({
  ...(await orig<typeof AuthHelpers>()),
  openLoginPopup: auth.openLoginPopup,
}));
vi.mock('~/utils/consumer-blob-upload', async (orig) => ({
  ...(await orig<typeof ConsumerBlobUpload>()),
  uploadConsumerBlob: auth.uploadConsumerBlob,
}));

vi.mock('~/utils/media-preprocessors', () => ({
  getVideoData: vi.fn(async () => ({ videoWidth: 1280, videoHeight: 720 })),
}));

vi.mock('~/components/EdgeMedia/EdgeVideo', () => ({
  EdgeVideo: ({ src }: { src: string }) => <div data-testid="edge-video" data-src={src} />,
}));

import { VideoInput } from '~/components/generation_v2/inputs/VideoInput';
import { trpc } from '~/utils/trpc';

const useQueryMock = vi.mocked(trpc.orchestrator.getVideoMetadata.useQuery);

// Convenience: tRPC's UseQueryResult is large; tests only read data/isLoading/error.
const queryResult = (over: Partial<{ data: unknown; isLoading: boolean; error: unknown }> = {}) =>
  ({ data: undefined, isLoading: false, error: null, ...over } as any);

const ORCH_URL = 'https://orchestration.civitai.com/v1/blob/abc.mp4';
const NON_ORCH_URL = 'https://example.com/some-video.mp4';

describe('VideoInput (data-driven / tRPC-backed)', () => {
  beforeEach(() => {
    useQueryMock.mockReset();
    useQueryMock.mockReturnValue(queryResult());
  });

  test('query is DISABLED (enabled:false) when no video is selected', async () => {
    renderWithProviders(<VideoInput value={undefined} onChange={vi.fn()} />);

    // Dropzone (empty state) renders, proving we mounted the no-video branch.
    await expect
      .element(page.getByText('Drag a video here or click to select'))
      .toBeInTheDocument();

    // The hook is still CALLED (hooks can't be conditional) but gated off.
    expect(useQueryMock).toHaveBeenCalled();
    const [, opts] = useQueryMock.mock.calls.at(-1)!;
    expect((opts as any).enabled).toBe(false);
  });

  test('query is DISABLED for a non-orchestrator URL (isOrchestratorUrl gate)', async () => {
    renderWithProviders(<VideoInput value={{ url: NON_ORCH_URL }} onChange={vi.fn()} />);

    // Video preview branch mounted (our EdgeVideo stub).
    await expect.element(page.getByTestId('edge-video')).toBeInTheDocument();

    const [args, opts] = useQueryMock.mock.calls.at(-1)!;
    expect((args as any).videoUrl).toBe(NON_ORCH_URL);
    expect((opts as any).enabled).toBe(false);
    // ...and the "From Generation" badge (isFromOrchestrator) must NOT show.
    await expect.element(page.getByText('From Generation')).not.toBeInTheDocument();
  });

  test('query is ENABLED for an orchestrator URL', async () => {
    renderWithProviders(<VideoInput value={{ url: ORCH_URL }} onChange={vi.fn()} />);

    // Await a render-committed assertion before reading mock.calls (render is
    // async-committed in browser mode; reading calls eagerly races the mount).
    // isFromOrchestrator true -> the "From Generation" badge renders.
    await expect.element(page.getByText('From Generation')).toBeInTheDocument();

    const [args, opts] = useQueryMock.mock.calls.at(-1)!;
    expect((args as any).videoUrl).toBe(ORCH_URL);
    expect((opts as any).enabled).toBe(true);
  });

  test('success: serverMetadata.fps drives the FPS badge', async () => {
    useQueryMock.mockReturnValue(queryResult({ data: { fps: 24, duration: 'PT2S' } }));

    renderWithProviders(<VideoInput value={{ url: ORCH_URL }} onChange={vi.fn()} />);

    // Case-sensitive regex so the literal "FPS" label is genuinely pinned
    // (a plain string query normalizes loosely and would pass on "24 fps").
    await expect.element(page.getByText(/24 FPS/)).toBeInTheDocument();
  });

  test('no FPS badge when serverMetadata is absent', async () => {
    useQueryMock.mockReturnValue(queryResult({ data: undefined }));

    renderWithProviders(<VideoInput value={{ url: ORCH_URL }} onChange={vi.fn()} />);

    // Preview is up (orchestrator badge present) but no FPS overlay.
    await expect.element(page.getByText('From Generation')).toBeInTheDocument();
    await expect.element(page.getByText(/FPS/)).not.toBeInTheDocument();
  });

  test('error: metadataError renders the failure Alert', async () => {
    useQueryMock.mockReturnValue(queryResult({ error: { message: 'boom' } }));

    renderWithProviders(<VideoInput value={{ url: ORCH_URL }} onChange={vi.fn()} />);

    await expect.element(page.getByText('Failed to load video metadata: boom')).toBeInTheDocument();
  });

  test('success: fetched metadata + video dimensions propagate to onChange', async () => {
    // The data-driven CONTRACT (the reason this is a tRPC-backed input): the
    // fetched fps + duration plus the <video>'s real dimensions flow back into
    // the form value via onChange. width/height come from getVideoData (the
    // mocked video element, 1280x720), NOT from serverMetadata's width/height —
    // so we feed a faithful full shape but assert dimensions resolve from the
    // element. duration runs through the REAL `@civitai/orchestration-client` TimeSpan (it is
    // NOT mocked in the component project — the @civitai/orchestration-client mock lives only
    // in the unit setup). TimeSpan parses .NET `HH:MM:SS.ticks`, so '00:00:02.0'
    // -> totalSeconds 2; note a tick-less '00:00:02' parses to 0, so the real
    // wire format must carry fractional ticks for this branch to be non-zero.
    useQueryMock.mockReturnValue(
      queryResult({ data: { fps: 24, width: 1920, height: 1080, duration: '00:00:02.0' } })
    );
    const onChange = vi.fn();

    renderWithProviders(<VideoInput value={{ url: ORCH_URL }} onChange={onChange} />);

    // The effect fires only after getVideoData resolves videoDimensions (async),
    // so poll rather than asserting eagerly.
    await vi.waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        url: ORCH_URL,
        metadata: { fps: 24, width: 1280, height: 720, duration: 2 },
      })
    );
  });
});

describe('VideoInput — picking a video', () => {
  beforeEach(() => {
    useQueryMock.mockReset();
    useQueryMock.mockReturnValue(queryResult());
    auth.currentUser = { id: 1 };
    auth.openLoginPopup.mockReset();
    auth.uploadConsumerBlob.mockReset().mockResolvedValue({ url: ORCH_URL, available: true });
  });

  async function pickVideo() {
    const input = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('input[type=file]');
      if (!el) throw new Error('file input not found');
      return el;
    });
    await userEvent.upload(
      input,
      new File([new Uint8Array([1])], 'clip.mp4', { type: 'video/mp4' })
    );
  }

  test('signed out: opens sign-in instead of uploading', async () => {
    auth.currentUser = null;
    const onChange = vi.fn();
    renderWithProviders(<VideoInput value={undefined} onChange={onChange} />);
    await pickVideo();

    await vi.waitFor(() => expect(auth.openLoginPopup).toHaveBeenCalledTimes(1));
    const here = window.location.pathname + window.location.search + window.location.hash;
    expect(auth.openLoginPopup).toHaveBeenCalledWith(here, 'image-upload');
    await new Promise((r) => setTimeout(r, 200));
    expect(auth.uploadConsumerBlob).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  // Opening the queue tab unmounts the form, and the video must still be there on return.
  test('a dropped file still lands after the form unmounts', async () => {
    let finish!: (blob: { url: string; available: boolean }) => void;
    auth.uploadConsumerBlob.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const onChange = vi.fn();
    const { unmount } = await renderWithProviders(
      <VideoInput value={undefined} onChange={onChange} />
    );
    await pickVideo();
    await vi.waitFor(() => expect(auth.uploadConsumerBlob).toHaveBeenCalled());
    await unmount();

    finish({ url: ORCH_URL, available: true });
    await vi.waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({ url: ORCH_URL, metadata: undefined })
    );
  });

  test('signed in: uploads and does not open sign-in', async () => {
    auth.currentUser = { id: 1 };
    const onChange = vi.fn();
    renderWithProviders(<VideoInput value={undefined} onChange={onChange} />);
    await pickVideo();

    await vi.waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({ url: ORCH_URL, metadata: undefined })
    );
    expect(auth.uploadConsumerBlob).toHaveBeenCalledTimes(1);
    expect(auth.openLoginPopup).not.toHaveBeenCalled();
  });
});

describe('VideoInput — giving a video address', () => {
  const CIVITAI_URL = 'https://image.civitai.com/account/video-id/original=true/clip.mp4';
  const TOO_LARGE = 64 * 1024 ** 2 + 1;
  const mp4 = () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'video/mp4' } });
  const fetchMock = vi.fn<typeof fetch>();

  const respond = (get: () => Response | Promise<Response>, head = () => new Response()) =>
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'HEAD' ? head() : get()));
  const downloads = () => fetchMock.mock.calls.filter(([, init]) => init?.method !== 'HEAD');

  beforeEach(() => {
    useQueryMock.mockReset();
    useQueryMock.mockReturnValue(queryResult());
    auth.currentUser = { id: 1 };
    auth.openLoginPopup.mockReset();
    auth.uploadConsumerBlob.mockReset().mockResolvedValue({ url: ORCH_URL, available: true });
    fetchMock.mockReset();
    respond(mp4);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function dropAddress(target: HTMLElement, url: string) {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData('text/uri-list', url);
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }

  async function dragIntoDropzone(url: string) {
    const text = page.getByText('Drag a video here or click to select');
    await expect.element(text).toBeInTheDocument();
    await dropAddress(text.element() as HTMLElement, url);
  }

  const field = () => page.getByPlaceholder('Drop a video or provide a URL');

  const waysIn = [
    { way: 'dragged into the dropzone', layout: 'default', give: dragIntoDropzone },
    {
      way: 'dragged onto the address field',
      layout: 'url-input',
      give: async (url: string) => {
        await expect.element(field()).toBeInTheDocument();
        await dropAddress(field().element() as HTMLElement, url);
      },
    },
    {
      way: 'typed',
      layout: 'url-input',
      give: async (url: string) => {
        await field().fill(url);
        await userEvent.keyboard('{Enter}');
      },
    },
    {
      way: 'pasted',
      layout: 'url-input',
      give: async (url: string) => {
        await expect.element(field()).toBeInTheDocument();
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', url);
        field()
          .element()
          .dispatchEvent(
            new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })
          );
      },
    },
  ] as const;

  test.each(waysIn)('a Civitai address $way is uploaded and replaced', async ({ layout, give }) => {
    const onChange = vi.fn();
    renderWithProviders(<VideoInput value={undefined} onChange={onChange} layout={layout} />);
    await give(CIVITAI_URL);

    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls).toEqual([[{ url: ORCH_URL, metadata: undefined }]]);
    expect(downloads().map(([url]) => url)).toEqual([CIVITAI_URL]);
    expect(auth.uploadConsumerBlob.mock.calls[0][0].type).toBe('video/mp4');
  });

  test.each([
    ['an uploaded address', ORCH_URL],
    ["another site's address", NON_ORCH_URL],
    ['a lookalike host', 'https://image.civitai.com.example.com/clip.mp4'],
    ['a Civitai host in the query', 'https://example.com/clip.mp4?from=image.civitai.com'],
  ])('%s is used as given', async (_name, url) => {
    const onChange = vi.fn();
    renderWithProviders(<VideoInput value={undefined} onChange={onChange} />);
    await dragIntoDropzone(url);

    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls).toEqual([[{ url, metadata: undefined }]]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(auth.uploadConsumerBlob).not.toHaveBeenCalled();
  });

  test.each(['blobs-b2.civitai.com', 'image-b2.civitai.com'])(
    'an address on %s is uploaded',
    async (host) => {
      const onChange = vi.fn();
      renderWithProviders(<VideoInput value={undefined} onChange={onChange} />);
      await dragIntoDropzone(`https://${host}/file/clip.mp4`);

      await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
      expect(onChange.mock.calls).toEqual([[{ url: ORCH_URL, metadata: undefined }]]);
    }
  );

  test('a disabled box ignores a dragged address', async () => {
    const onChange = vi.fn();
    renderWithProviders(<VideoInput value={undefined} onChange={onChange} disabled />);
    await dragIntoDropzone(NON_ORCH_URL);
    await dragIntoDropzone(CIVITAI_URL);

    expect(onChange).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('the size check failing to answer does not stop the upload', async () => {
    respond(mp4, () => {
      throw new TypeError('Failed to fetch');
    });
    const onChange = vi.fn();
    renderWithProviders(<VideoInput value={undefined} onChange={onChange} />);
    await dragIntoDropzone(CIVITAI_URL);

    await vi.waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({ url: ORCH_URL, metadata: undefined })
    );
  });

  test.each([
    {
      name: 'a failed load',
      setup: () => respond(() => new Response(null, { status: 404 })),
      message: 'Failed to load the video from that address',
    },
    {
      name: 'a picture',
      setup: () => respond(() => new Response('x', { headers: { 'content-type': 'image/jpeg' } })),
      message: 'That address is not an MP4 or WebM video',
    },
    {
      name: 'a download over the size limit',
      setup: () =>
        respond(
          () =>
            new Response(new Uint8Array(TOO_LARGE), { headers: { 'content-type': 'video/mp4' } })
        ),
      message: /^Video must be smaller than/,
    },
    {
      name: 'a failed upload',
      setup: () => auth.uploadConsumerBlob.mockRejectedValue(new Error('Upload stalled.')),
      message: 'Upload stalled.',
    },
  ])('$name shows an error and sets nothing', async ({ setup, message }) => {
    setup();
    const onChange = vi.fn();
    renderWithProviders(<VideoInput value={undefined} onChange={onChange} />);
    await dragIntoDropzone(CIVITAI_URL);

    await expect.element(page.getByText(message)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    // Ready for another try, not stuck on the progress state.
    await expect
      .element(page.getByText('Drag a video here or click to select'))
      .toBeInTheDocument();
  });

  test('a video reported over the size limit is refused without downloading it', async () => {
    respond(mp4, () => new Response(null, { headers: { 'content-length': `${TOO_LARGE}` } }));
    const onChange = vi.fn();
    renderWithProviders(<VideoInput value={undefined} onChange={onChange} />);
    await dragIntoDropzone(CIVITAI_URL);

    await expect.element(page.getByText(/^Video must be smaller than/)).toBeInTheDocument();
    expect(downloads()).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });

  test('signed out: a Civitai address opens sign-in and sets nothing', async () => {
    auth.currentUser = null;
    const onChange = vi.fn();
    renderWithProviders(<VideoInput value={undefined} onChange={onChange} />);
    await dragIntoDropzone(CIVITAI_URL);

    await vi.waitFor(() => expect(auth.openLoginPopup).toHaveBeenCalledTimes(1));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  async function startUpload() {
    let finish!: () => void;
    auth.uploadConsumerBlob.mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({ url: ORCH_URL, available: true });
      })
    );
    await dragIntoDropzone(CIVITAI_URL);
    await vi.waitFor(() => expect(auth.uploadConsumerBlob).toHaveBeenCalled());
    return async () => {
      finish();
      await new Promise((r) => setTimeout(r, 50));
    };
  }

  test('a late upload does not overwrite a newer choice', async () => {
    const onChange = vi.fn();
    const { rerender } = await renderWithProviders(
      <VideoInput value={undefined} onChange={onChange} />
    );
    const finishUpload = await startUpload();
    await rerender(<VideoInput value={{ url: NON_ORCH_URL }} onChange={onChange} />);
    await expect.element(page.getByTestId('edge-video')).toBeInTheDocument();

    await finishUpload();
    expect(onChange).not.toHaveBeenCalled();

    await rerender(<VideoInput value={undefined} onChange={onChange} />);
    await expect
      .element(page.getByText('Drag a video here or click to select'))
      .toBeInTheDocument();
  });

  test('a newer choice made during the size check stops the download', async () => {
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation(async (_url, init) =>
      init?.method === 'HEAD' ? new Promise((resolve) => (answer = resolve)) : mp4()
    );
    const { rerender } = await renderWithProviders(
      <VideoInput value={undefined} onChange={vi.fn()} />
    );
    await dragIntoDropzone(CIVITAI_URL);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await rerender(<VideoInput value={{ url: NON_ORCH_URL }} onChange={vi.fn()} />);

    answer(new Response());
    await new Promise((r) => setTimeout(r, 50));
    expect(downloads()).toEqual([]);
  });

  test('a late upload does not land after the box is removed', async () => {
    const onChange = vi.fn();
    const { unmount } = await renderWithProviders(
      <VideoInput value={undefined} onChange={onChange} />
    );
    const finishUpload = await startUpload();
    await unmount();

    await finishUpload();
    expect(onChange).not.toHaveBeenCalled();
  });

  // ControlVideoInput's onChange spreads the entry it closed over, so an old one undoes edits.
  test('the upload is reported to the current onChange, not the one it started with', async () => {
    const first = vi.fn();
    const latest = vi.fn();
    const { rerender } = await renderWithProviders(
      <VideoInput value={undefined} onChange={first} />
    );
    const finishUpload = await startUpload();
    await rerender(<VideoInput value={undefined} onChange={latest} />);

    await finishUpload();
    expect(latest).toHaveBeenCalledWith({ url: ORCH_URL, metadata: undefined });
    expect(first).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { useRef, type RefObject } from 'react';
import type * as AdsProvider from '~/components/Ads/AdsProvider';
import type * as ConsumerBlobUpload from '~/utils/consumer-blob-upload';
import { ImageSearchUpload } from '~/components/Search/ImageSearchUpload/ImageSearchUpload';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { uploadConsumerBlob } from '~/utils/consumer-blob-upload';

// The real upload unless a test scripts its result: the upload itself is not what is tested here.
vi.mock('~/utils/consumer-blob-upload', async (importOriginal) => {
  const actual = await importOriginal<typeof ConsumerBlobUpload>();
  return { ...actual, uploadConsumerBlob: vi.fn(actual.uploadConsumerBlob) };
});
vi.mock('~/components/Ads/AdsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof AdsProvider>()),
  useAdsContext: () => ({ adsEnabled: false, useDirectAds: false }),
}));
// A result card that needs none of the feed's providers: the grid around it is under test.
vi.mock('~/components/Image/Infinite/ImagesCard', () => ({
  ImagesCardMemoized: ({ data }: { data: { id: number } }) => (
    <div data-testid="result-card">{data.id}</div>
  ),
}));

const PRESIGN_PATH = '/api/orchestrator/getConsumerBlobUploadUrl';
const HINT = 'Enter the item you started from to search with your image.';

/** No tRPC call is answered: each test ends before the upload gets past its presign request. */
function renderUpload() {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <ImageSearchUpload />
    </ScriptedTrpcNetwork>
  );
}

function pngFile(name: string) {
  return new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
}

/**
 * Hands a file to the dropzone through its file input. react-dropzone routes a pick and a drop
 * through the same `onDrop`; a synthetic drop event reaches the handler in browser mode but
 * delivers no files, so the input is the path a test can drive.
 */
async function dropFile(file: File) {
  const input = await vi.waitFor(() => {
    const el = document.querySelector<HTMLInputElement>('.mantine-Dropzone-root input[type=file]');
    if (!el) throw new Error('dropzone input not found');
    return el;
  });
  await userEvent.upload(input, file);
}

describe('ImageSearchUpload — a file dropped before the source is entered', () => {
  let presigns: string[];

  beforeEach(() => {
    presigns = [];
    const realFetch = window.fetch.bind(window);
    vi.spyOn(window, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(PRESIGN_PATH)) {
        presigns.push(url);
        // Never settles: the upload stays in flight, so nothing retries or re-presigns.
        return new Promise<Response>(() => undefined);
      }
      return realFetch(input, init);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('is held with a hint and its name, and sends no presign request', async () => {
    renderUpload();
    await dropFile(pngFile('held-cat.png'));

    await expect.element(page.getByText(HINT)).toBeVisible();
    await expect.element(page.getByText('held-cat.png', { exact: false })).toBeVisible();
    await new Promise((r) => setTimeout(r, 200));
    expect(presigns).toHaveLength(0);
  });

  test('is uploaded exactly once after a valid source is entered and Search is clicked', async () => {
    renderUpload();
    await dropFile(pngFile('held-dog.png'));
    await expect.element(page.getByText(HINT)).toBeVisible();

    await page.getByLabelText('ID').fill('123');
    expect(presigns).toHaveLength(0);
    await page.getByRole('button', { name: 'Search', exact: true }).click();

    await expect.element(page.getByText('Uploading…')).toBeVisible();
    await vi.waitFor(() => expect(presigns).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 200));
    expect(presigns).toHaveLength(1);
  });

  test('with a source already entered, a drop starts the upload directly', async () => {
    renderUpload();
    await page.getByLabelText('ID').fill('456');
    await dropFile(pngFile('direct.png'));

    await vi.waitFor(() => expect(presigns).toHaveLength(1));
    expect(document.body.textContent).not.toContain(HINT);
  });
});

describe('ImageSearchUpload — results', () => {
  const BLOB_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/blob-1?sig=s';
  const hit = (id: number) => ({ id, width: 512, height: 512, nsfwLevel: 1 });

  /** The page as the app lays it out: in the app's scroll area, with no feed layout around it. */
  function ScrollArea({ children }: { children: React.ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    return (
      <ScrollAreaContext.Provider value={{ ref: ref as RefObject<HTMLDivElement> }}>
        <div ref={ref} style={{ height: 800, width: 1200, overflowY: 'auto' }}>
          {children}
        </div>
      </ScrollAreaContext.Provider>
    );
  }

  afterEach(() => {
    vi.mocked(uploadConsumerBlob).mockReset();
  });

  test('shows a card for each hit once the search answers', async () => {
    vi.mocked(uploadConsumerBlob).mockResolvedValueOnce({ url: BLOB_URL } as never);
    renderWithProviders(
      <ScriptedTrpcNetwork
        answer={(path) => {
          if (path === 'imageSearchUpload.prepare') return { uploadId: 'up-1' };
          if (path === 'imageSearchUpload.status') return { status: 'ready' };
          if (path === 'imageSearchUpload.search') return { items: [hit(11), hit(12)] };
          return undefined;
        }}
      >
        <FeatureFlagsProvider flags={{} as FeatureAccess}>
          <ScrollArea>
            <ImageSearchUpload />
          </ScrollArea>
        </FeatureFlagsProvider>
      </ScriptedTrpcNetwork>
    );
    await page.getByLabelText('ID').fill('123');
    await dropFile(pngFile('cat.png'));

    await vi.waitFor(() => expect(page.getByTestId('result-card').elements()).toHaveLength(2));
    expect(document.body.textContent).not.toContain('MasonryContext not in tree');
  });
});

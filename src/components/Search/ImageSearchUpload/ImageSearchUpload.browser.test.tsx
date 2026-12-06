import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { AdsContext } from '~/components/Ads/AdsProvider';
import { ImageSearchUpload } from '~/components/Search/ImageSearchUpload/ImageSearchUpload';
import { ScrollArea } from '~/components/ScrollArea/ScrollArea';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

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

  /** Stub card: ImagesCardMemoized needs feed providers this test does not mount. */
  function Card({ data }: { data: { id: number } }) {
    return <div data-testid="result-card">{data.id}</div>;
  }

  class BlobStoreXhr extends EventTarget {
    status = 0;
    responseText = '';
    readonly upload = new EventTarget();
    open = () => undefined;
    setRequestHeader = () => undefined;
    getResponseHeader() {
      return null;
    }
    abort = () => undefined;
    send() {
      setTimeout(() => {
        this.status = 200;
        this.responseText = JSON.stringify({ id: 'blob-1', url: BLOB_URL });
        this.upload.dispatchEvent(new Event('load'));
        this.dispatchEvent(new Event('loadend'));
      });
    }
  }

  beforeEach(() => {
    const realFetch = window.fetch.bind(window);
    vi.spyOn(window, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(PRESIGN_PATH))
        return Promise.resolve(Response.json({ uploadUrl: 'https://blobs.test/upload' }));
      return realFetch(input, init);
    });
    vi.stubGlobal('XMLHttpRequest', BlobStoreXhr);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('shows a card for each hit once the search answers, with no feed layout around it', async () => {
    renderWithProviders(
      <ScriptedTrpcNetwork
        answer={(path, input) => {
          if (path === 'imageSearchUpload.prepare') return { uploadId: 'up-1' };
          if (path === 'imageSearchUpload.status') return { status: 'ready' };
          if (
            path === 'imageSearchUpload.search' &&
            (input as { uploadId?: string; uploadUrl?: string }).uploadId === 'up-1' &&
            (input as { uploadUrl?: string }).uploadUrl === BLOB_URL
          )
            return { items: [hit(11), hit(12)] };
          return undefined;
        }}
      >
        <FeatureFlagsProvider flags={{} as FeatureAccess}>
          <AdsContext.Provider
            value={{ adsEnabled: false, adTagAllowed: false, useDirectAds: false }}
          >
            <ScrollArea style={{ height: 800, width: 1200, overflowY: 'auto' }}>
              <ImageSearchUpload renderItem={Card as never} />
            </ScrollArea>
          </AdsContext.Provider>
        </FeatureFlagsProvider>
      </ScriptedTrpcNetwork>
    );
    await page.getByLabelText('ID').fill('123');
    await dropFile(pngFile('cat.png'));

    await vi.waitFor(
      () =>
        expect(
          page
            .getByTestId('result-card')
            .elements()
            .map((el) => el.textContent)
        ).toEqual(['11', '12']),
      { timeout: 5000 }
    );
  });
});

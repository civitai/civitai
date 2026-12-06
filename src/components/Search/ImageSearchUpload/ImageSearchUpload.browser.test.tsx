import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { AdsContext } from '~/components/Ads/AdsProvider';
import {
  ImageSearchUpload,
  UploadResultsGrid,
} from '~/components/Search/ImageSearchUpload/ImageSearchUpload';
import { ScrollArea } from '~/components/ScrollArea/ScrollArea';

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

describe('UploadResultsGrid', () => {
  /** A result card that needs none of the feed's providers: the grid around it is under test. */
  function Card({ data }: { data: { id: number } }) {
    return <div data-testid="result-card">{data.id}</div>;
  }

  test('lays out a card for each hit without a feed layout around it', async () => {
    renderWithProviders(
      <AdsContext.Provider value={{ adsEnabled: false, adTagAllowed: false, useDirectAds: false }}>
        <ScrollArea style={{ height: 800, width: 1200, overflowY: 'auto' }}>
          <UploadResultsGrid
            items={[11, 12].map((id) => ({ id, width: 512, height: 512 }))}
            renderItem={Card}
          />
        </ScrollArea>
      </AdsContext.Provider>
    );

    await vi.waitFor(() =>
      expect(
        page
          .getByTestId('result-card')
          .elements()
          .map((el) => el.textContent)
      ).toEqual(['11', '12'])
    );
  });
});

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { chooseFiles, makeFullReadsFail } from '../../../../test/unreadable-files';
import type * as TrpcMod from '~/utils/trpc';
import type * as PostEditProviderMod from '~/components/Post/EditV2/PostEditProvider';
import type * as ShowCreatePostErrorMod from '~/components/Post/showCreatePostError';
import type * as MediaPreprocessors from '~/utils/media-preprocessors';
import type * as Notifications from '~/utils/notifications';
import type * as DeviceHelpers from '~/utils/device-helpers';
import type * as ApplicationError from '~/utils/application-error';
import type { TrackedFile } from '~/components/FileUpload/FileUploadProvider';

/**
 * The post editor offers the Files fallback for a dropped file whose read fails later on, but only
 * for a file still backed by the device: an in-memory copy taken at the pick cannot be refused by
 * the picker, so its failure is the image itself and keeps the ordinary error. The real dropzone and
 * upload hook run; only preparing the file (preprocessFile) and the upload itself are replaced.
 */

const mocks = vi.hoisted(() => ({
  preprocessFile: vi.fn(),
  uploadToS3: vi.fn(),
  showErrorNotification: vi.fn(),
  images: [] as unknown[],
  post: { id: 1 } as { id: number } | null,
  params: {} as Record<string, unknown>,
  createPost: vi.fn(),
  addImage: vi.fn(),
  addSong: vi.fn(),
  addSongOptions: undefined as
    | undefined
    | {
        onSuccess: (data: Record<string, unknown>, payload: Record<string, unknown>) => void;
        onError: (error: Error, payload: Record<string, unknown>) => void;
      },
  tiles: [] as { type: string; data: Record<string, unknown> }[],
  files: [] as TrackedFile[],
}));

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof TrpcMod>()),
    trpc: makeTrpcProxy({
      'post.create': {
        useMutation: () => ({ isPending: false, mutate: mocks.createPost, reset: vi.fn() }),
      },
      'post.addImage': {
        useMutation: () => ({ isPending: false, mutate: mocks.addImage, reset: vi.fn() }),
      },
      'post.addSong': {
        useMutation: (options: typeof mocks.addSongOptions) => {
          mocks.addSongOptions = options;
          return { isPending: false, mutate: mocks.addSong, reset: vi.fn() };
        },
      },
    }),
  };
});

vi.mock('~/components/Post/EditV2/PostEditProvider', async (orig) => ({
  ...(await orig<typeof PostEditProviderMod>()),
  usePostEditStore: (selector: (state: unknown) => unknown) =>
    selector({
      post: mocks.post,
      images: mocks.images,
      setImages: (update: (tiles: typeof mocks.tiles) => typeof mocks.tiles) => {
        mocks.tiles = update([...mocks.tiles]);
      },
    }),
  usePostEditParams: () => mocks.params,
}));

vi.mock('~/components/Post/showCreatePostError', async (orig) => ({
  ...(await orig<typeof ShowCreatePostErrorMod>()),
  useShowCreatePostError: () => vi.fn(),
}));

vi.mock('~/hooks/useS3Upload', () => ({
  useS3Upload: () => ({
    files: mocks.files,
    uploadToS3: mocks.uploadToS3,
    resetFiles: vi.fn(),
    removeFile: vi.fn(),
  }),
}));

vi.mock('~/utils/media-preprocessors', async (orig) => ({
  ...(await orig<typeof MediaPreprocessors>()),
  preprocessFile: mocks.preprocessFile,
}));

vi.mock('~/utils/notifications', async (orig) => ({
  ...(await orig<typeof Notifications>()),
  showErrorNotification: mocks.showErrorNotification,
}));

vi.mock('~/utils/device-helpers', async (orig) => ({
  ...(await orig<typeof DeviceHelpers>()),
  isAndroidDevice: () => true,
}));

vi.mock('~/utils/application-error', async (orig) => ({
  ...(await orig<typeof ApplicationError>()),
  reportApplicationError: vi.fn(async () => undefined),
}));

// eslint-disable-next-line import/first
import { PostImageDropzone } from '~/components/Post/EditV2/PostImageDropzone';
// eslint-disable-next-line import/first
import { POST_IMAGE_LIMIT } from '~/server/common/constants';
// eslint-disable-next-line import/first
import {
  hasGeneratorMediaReceiver,
  orchestratorMediaTransmitter,
} from '~/store/post-image-transmitter.store';

const PICK_MESSAGE =
  "Your phone's photo picker gave us a file we can't open. Choose it from Files instead.";

const imageFile = (name: string) =>
  new File([new Uint8Array([1, 2, 3])], name, { type: 'image/jpeg' });
/** A pick still backed by the device: its pick-time copy is not taken (its full read fails). */
const devicePick = (name: string) => imageFile(`uncopied-${name}`);

const notReadable = () => new DOMException('could not be read', 'NotReadableError');

function prepared(file: File) {
  return {
    type: 'image' as const,
    name: file.name,
    mimeType: file.type,
    objectUrl: URL.createObjectURL(file),
    metadata: { size: file.size, width: 10, height: 10, hash: '' },
    meta: undefined,
  };
}

function dropzoneInput() {
  return vi.waitFor(() => {
    const input = document.querySelector<HTMLInputElement>(
      '[data-testid="post-dropzone"] input[type=file]:not([data-testid="unreadable-pick-files-input"])'
    );
    if (!input) throw new Error('dropzone input not found');
    return input;
  });
}

function renderDropzone(props: { showProgress?: boolean } = {}) {
  renderWithProviders(
    <div data-testid="post-dropzone">
      <PostImageDropzone {...props} />
    </div>,
    { user: { id: 1, muted: false } }
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('PostImageDropzone — a dropped file whose read fails later', () => {
  let restoreFullReads = () => undefined as void;
  beforeEach(() => {
    mocks.images = [];
    mocks.preprocessFile.mockReset();
    mocks.uploadToS3.mockReset().mockImplementation(() => new Promise(() => undefined));
    mocks.showErrorNotification.mockReset();
    restoreFullReads = makeFullReadsFail();
  });
  afterEach(() => restoreFullReads());

  test('still backed by the device: the Files fallback is offered, with no error notification', async () => {
    mocks.preprocessFile.mockRejectedValue(notReadable());
    renderDropzone();
    await chooseFiles(dropzoneInput(), [devicePick('0.jpg')]);

    await expect.element(page.getByText(PICK_MESSAGE, { exact: true })).toBeVisible();
    expect(mocks.showErrorNotification).not.toHaveBeenCalled();
  });

  test('an in-memory copy taken at the pick: its failure keeps the error notification', async () => {
    mocks.preprocessFile.mockRejectedValue(notReadable());
    renderDropzone();
    await chooseFiles(dropzoneInput(), [imageFile('photo-0.jpg')]);

    await vi.waitFor(() => expect(mocks.showErrorNotification).toHaveBeenCalledTimes(1));
    await sleep(200);
    expect(page.getByText(PICK_MESSAGE).elements()).toHaveLength(0);
  });

  test('the next drop clears the fallback the last one raised', async () => {
    mocks.preprocessFile.mockRejectedValueOnce(notReadable());
    renderDropzone();
    await chooseFiles(dropzoneInput(), [devicePick('0.jpg')]);
    await expect.element(page.getByText(PICK_MESSAGE, { exact: true })).toBeVisible();

    mocks.preprocessFile.mockImplementation(async (file: File) => prepared(file));
    await chooseFiles(dropzoneInput(), [imageFile('photo-1.jpg')]);
    await vi.waitFor(() => expect(mocks.uploadToS3).toHaveBeenCalledTimes(1));
    await expect.poll(() => page.getByText(PICK_MESSAGE).elements().length).toBe(0);
  });
});

describe('PostImageDropzone — a pick over the post limit', () => {
  beforeEach(() => {
    mocks.preprocessFile.mockReset().mockImplementation(async (file: File) => prepared(file));
    mocks.uploadToS3.mockReset().mockImplementation(() => new Promise(() => undefined));
    mocks.showErrorNotification.mockReset();
  });

  test('only as many files as the post has room for are read', async () => {
    mocks.images = Array.from({ length: POST_IMAGE_LIMIT - 2 }, (_, i) => ({
      type: 'added',
      data: { id: i, url: `u${i}` },
    }));
    const files = [0, 1, 2].map((i) => imageFile(`photo-${i}.jpg`));
    const fullReads = files.map((file) => vi.spyOn(file, 'arrayBuffer'));
    renderDropzone();
    await chooseFiles(dropzoneInput(), files);

    await vi.waitFor(() => expect(mocks.uploadToS3).toHaveBeenCalledTimes(2));
    expect(fullReads.map((read) => read.mock.calls.length)).toEqual([1, 1, 0]);
  });

  test('counts uploads still in flight against the limit', async () => {
    mocks.images = Array.from({ length: POST_IMAGE_LIMIT - 2 }, (_, i) => ({
      type: 'added',
      data: { id: i, url: `u${i}` },
    }));
    renderDropzone();
    await chooseFiles(dropzoneInput(), [imageFile('first-0.jpg'), imageFile('first-1.jpg')]);
    await vi.waitFor(() => expect(mocks.uploadToS3).toHaveBeenCalledTimes(2));
    await expect
      .element(page.getByText(`${POST_IMAGE_LIMIT} / ${POST_IMAGE_LIMIT} files`, { exact: true }))
      .toBeVisible();
  });

  test('shows how many of the post limit are used', async () => {
    mocks.images = Array.from({ length: POST_IMAGE_LIMIT - 2 }, (_, i) => ({
      type: 'added',
      data: { id: i, url: `u${i}` },
    }));
    renderDropzone();

    await expect
      .element(
        page.getByText(`${POST_IMAGE_LIMIT - 2} / ${POST_IMAGE_LIMIT} files`, { exact: true })
      )
      .toBeVisible();
  });
});

// A 1x1 PNG: it loads, so the tile keeps it as an image.
const SOURCE_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('PostImageDropzone — items on their way to the post', () => {
  beforeEach(() => {
    mocks.images = [];
    mocks.preprocessFile.mockReset().mockImplementation(async (file: File) => prepared(file));
    mocks.uploadToS3.mockReset().mockImplementation(() => new Promise(() => undefined));
    mocks.showErrorNotification.mockReset();
    // Never answers: a batch with no post waits on its create.
    mocks.createPost.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    mocks.post = { id: 1 };
    mocks.params = {};
    mocks.files = [];
  });

  test('generator media shows from its source url, preparing, while it is still downloading', async () => {
    // The download never finishes: the item has no File yet.
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => undefined));
    orchestratorMediaTransmitter.setUrls('generator', [{ url: SOURCE_URL }]);
    mocks.params = { src: 'generator' };
    renderDropzone();

    await vi.waitFor(() => {
      const img = document.querySelector<HTMLImageElement>('[aria-label="Uploading"] img');
      expect(img?.getAttribute('src')).toBe(SOURCE_URL);
    });
    expect(document.querySelector('[aria-label="Uploading"]')?.textContent).toContain('Preparing…');
  });

  test('a downloaded item stays preparing until it is queued for upload, then its tile goes', async () => {
    const png = await (await fetch(SOURCE_URL)).blob();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(png));
    let preparingAtUpload: boolean | undefined;
    mocks.uploadToS3.mockImplementation(() => {
      preparingAtUpload = !!document.body.textContent?.includes('Preparing…');
      return new Promise(() => undefined);
    });
    orchestratorMediaTransmitter.setUrls('generator', [{ url: SOURCE_URL }]);
    mocks.params = { src: 'generator' };
    renderDropzone();

    await vi.waitFor(() => expect(mocks.uploadToS3).toHaveBeenCalledTimes(1));
    expect(preparingAtUpload).toBe(true);
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('Preparing…'));
  });

  describe('a song from the generator', () => {
    const SONG = {
      url: 'https://orchestration.civitai.com/v2/consumer/blobs/blob-1.mp3',
      mediaType: 'audio' as const,
      generationWorkflowId: 'wf-1',
      generatedOutput: { workflowId: 'wf-1', blobId: 'blob-1' },
      meta: { prompt: 'synthwave' },
      audioMetadata: { title: 'Night Drive' },
    };
    beforeEach(() => {
      mocks.addImage.mockReset();
      mocks.addSong.mockReset();
      mocks.tiles = [];
      mocks.params = { src: 'generator', postId: 1 };
    });

    test('is added by naming its output, never downloaded or uploaded', async () => {
      orchestratorMediaTransmitter.setUrls('generator', [SONG]);
      renderDropzone();

      await vi.waitFor(() => expect(mocks.addSong).toHaveBeenCalledTimes(1));
      expect(mocks.addSong.mock.calls[0][0]).toMatchObject({
        postId: 1,
        generatedOutput: SONG.generatedOutput,
        meta: SONG.meta,
        metadata: SONG.audioMetadata,
      });
      expect(mocks.preprocessFile).not.toHaveBeenCalled();
      expect(mocks.uploadToS3).not.toHaveBeenCalled();
      expect(mocks.tiles.map((tile) => tile.type)).toEqual(['resolving']);
    });

    test('keeps its place between the images it was picked with', async () => {
      const png = await (await fetch(SOURCE_URL)).blob();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(png));
      let key = 0;
      mocks.uploadToS3.mockImplementation(async () => ({
        key: `00000000-0000-4000-8000-00000000000${++key}`,
        url: 'https://uploaded',
      }));
      orchestratorMediaTransmitter.setUrls('generator', [
        { url: `${SOURCE_URL}#first` },
        SONG,
        { url: `${SOURCE_URL}#last` },
      ]);
      renderDropzone();

      await vi.waitFor(() => expect(mocks.addImage).toHaveBeenCalledTimes(2));
      const songIndex = mocks.addSong.mock.calls[0][0].index;
      const imageIndexes = mocks.addImage.mock.calls
        .map(([payload]) => payload.index)
        .sort((a, b) => a - b);
      expect(imageIndexes).toEqual([songIndex - 1, songIndex + 1]);
    });

    test('its tile becomes the added song, and it can be added again once added', async () => {
      orchestratorMediaTransmitter.setUrls('generator', [SONG, SONG]);
      renderDropzone();

      await vi.waitFor(() => expect(mocks.addSong).toHaveBeenCalledTimes(1));
      expect(mocks.tiles.map((tile) => tile.type)).toEqual(['resolving']);
      mocks.addSongOptions!.onSuccess({ id: 9, index: 1 }, mocks.addSong.mock.calls[0][0]);
      expect(mocks.tiles.map((tile) => tile.type)).toEqual(['added']);

      orchestratorMediaTransmitter.setUrls('generator', [SONG]);
      await vi.waitFor(() => expect(mocks.addSong).toHaveBeenCalledTimes(2));
    });

    test("a pick past the post's room keeps its first items, songs and files alike", async () => {
      const png = await (await fetch(SOURCE_URL)).blob();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(png));
      mocks.uploadToS3.mockImplementation(async () => ({
        key: '00000000-0000-4000-8000-000000000001',
        url: 'https://uploaded',
      }));
      mocks.images = Array.from({ length: POST_IMAGE_LIMIT - 2 }, (_, i) => ({
        type: 'added',
        data: { id: i, url: `u${i}` },
      }));
      const second = { ...SONG, generatedOutput: { workflowId: 'wf-1', blobId: 'blob-2' } };
      orchestratorMediaTransmitter.setUrls('generator', [
        { url: `${SOURCE_URL}#first` },
        SONG,
        { url: `${SOURCE_URL}#third` },
        second,
      ]);
      renderDropzone();

      await vi.waitFor(() => expect(mocks.addImage).toHaveBeenCalledTimes(1));
      expect(mocks.addSong).toHaveBeenCalledTimes(1);
      expect(mocks.addSong.mock.calls[0][0].generatedOutput).toEqual(SONG.generatedOutput);
      // After the post's own items, in pick order.
      const existing = POST_IMAGE_LIMIT - 2;
      expect(mocks.addImage.mock.calls[0][0].index).toBe(existing + 1);
      expect(mocks.addSong.mock.calls[0][0].index).toBe(existing + 2);
      await sleep(100);
      expect(mocks.uploadToS3).toHaveBeenCalledTimes(1);
      expect(mocks.addSong).toHaveBeenCalledTimes(1);
      mocks.images = [];
    });

    test('a full post takes nothing', async () => {
      mocks.images = Array.from({ length: POST_IMAGE_LIMIT }, (_, i) => ({
        type: 'added',
        data: { id: i, url: `u${i}` },
      }));
      orchestratorMediaTransmitter.setUrls('generator', [SONG]);
      renderDropzone();

      await sleep(300);
      expect(mocks.addSong).not.toHaveBeenCalled();
      mocks.images = [];
    });

    test('the server refusing it shows an error, not a tile still loading', async () => {
      orchestratorMediaTransmitter.setUrls('generator', [SONG]);
      renderDropzone();

      await vi.waitFor(() => expect(mocks.addSong).toHaveBeenCalledTimes(1));
      mocks.addSongOptions!.onError(new Error('not available'), mocks.addSong.mock.calls[0][0]);
      expect(mocks.tiles.map((tile) => tile.type)).toEqual(['error']);
    });
  });

  test('an item whose download fails does not stay preparing', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    orchestratorMediaTransmitter.setUrls('generator', [{ url: SOURCE_URL }]);
    mocks.params = { src: 'generator' };
    renderDropzone();

    await vi.waitFor(() => expect(mocks.showErrorNotification).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('Preparing…'));
    expect(mocks.uploadToS3).not.toHaveBeenCalled();
  });

  test('a batch whose post create a newer batch replaced does not stay preparing', async () => {
    const png = await (await fetch(SOURCE_URL)).blob();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(png));
    // No post yet: each batch waits on its own create, which never answers.
    mocks.post = null;
    const first = `${SOURCE_URL}#first`;
    const second = `${SOURCE_URL}#second`;
    mocks.params = { src: 'generator' };
    renderDropzone();
    const preparingSrcs = () =>
      [...document.querySelectorAll('[aria-label="Uploading"] img')].map((img) =>
        img.getAttribute('src')
      );

    orchestratorMediaTransmitter.setUrls('generator', [{ url: first }]);
    await vi.waitFor(() => expect(preparingSrcs()).toEqual([first]));
    await vi.waitFor(() => expect(mocks.createPost).toHaveBeenCalledTimes(1));

    orchestratorMediaTransmitter.setUrls('generator', [{ url: second }]);
    await vi.waitFor(() => expect(preparingSrcs()).toEqual([second]));
  });

  test('a batch whose post could not be created does not stay preparing', async () => {
    const png = await (await fetch(SOURCE_URL)).blob();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(png));
    mocks.post = null;
    mocks.createPost.mockImplementation((_input, options: { onError: (e: Error) => void }) =>
      options.onError(new Error('refused'))
    );
    orchestratorMediaTransmitter.setUrls('generator', [{ url: SOURCE_URL }]);
    mocks.params = { src: 'generator' };
    renderDropzone();

    await vi.waitFor(() => expect(mocks.createPost).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('Preparing…'));
    expect(mocks.uploadToS3).not.toHaveBeenCalled();
  });

  // The generator's Post on a storyline's create page: the editor is already mounted, and the
  // generator fills the slot before `src` reaches the query.
  test('generator media handed to an open editor is picked up when src arrives after it', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => undefined));
    const ui = (
      <div data-testid="post-dropzone">
        <PostImageDropzone />
      </div>
    );
    const { rerender } = await renderWithProviders(ui, { user: { id: 1, muted: false } });
    const preparingSrc = () =>
      document.querySelector('[aria-label="Uploading"] img')?.getAttribute('src');

    orchestratorMediaTransmitter.setUrls('generator', [{ url: SOURCE_URL }]);
    await sleep(100);
    expect(preparingSrc(), 'nothing to read without src').toBeUndefined();

    mocks.params = { src: 'generator' };
    await rerender(ui);
    await vi.waitFor(() => expect(preparingSrc()).toBe(SOURCE_URL));
    // The generator hands media over by `src` only while a dropzone is there to read it.
    expect(hasGeneratorMediaReceiver()).toBe(true);
  });

  test.each([
    { showProgress: true, tiles: [expect.stringMatching(/^blob:/), SOURCE_URL] },
    // Hidden upload progress hides the upload tile, not the preparing one.
    { showProgress: false, tiles: [SOURCE_URL] },
  ])(
    'showProgress $showProgress: an uploading file and preparing generator media',
    async ({ showProgress, tiles }) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => undefined));
      const file = imageFile('photo.jpg');
      mocks.files = [
        {
          file,
          progress: 30,
          uploaded: 1,
          size: file.size,
          speed: 0,
          timeRemaining: 0,
          status: 'uploading',
          abort: () => undefined,
          url: '',
          name: file.name,
        },
      ];
      orchestratorMediaTransmitter.setUrls('generator', [{ url: SOURCE_URL }]);
      mocks.params = { src: 'generator' };
      renderDropzone({ showProgress });

      const tileSrcs = () =>
        [...document.querySelectorAll('[aria-label="Uploading"] img')].map((img) =>
          img.getAttribute('src')
        );
      await vi.waitFor(() => expect(tileSrcs()).toEqual(tiles));
      // An upload tile mounts its img a render later, once its local url is made; the true case
      // shows it does within this wait.
      await sleep(200);
      expect(tileSrcs()).toEqual(tiles);
    }
  );
});

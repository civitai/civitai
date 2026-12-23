import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FileUtils from '~/utils/file-utils';

const h = vi.hoisted(() => ({ fetchBlob: vi.fn(), pushError: vi.fn() }));

vi.mock('~/utils/file-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof FileUtils>()),
  fetchBlob: h.fetchBlob,
}));
vi.mock('@grafana/faro-web-sdk', () => ({ faro: { api: { pushError: h.pushError } } }));

import {
  mediaDropzoneData,
  orchestratorMediaTransmitter,
  splitGeneratedSongs,
} from '~/store/post-image-transmitter.store';
import { MEDIA_IDLE_TIMEOUT_MS } from '~/utils/file-utils';

const OK_URL = 'https://orchestration.example.com/abc/ok.jpeg?token=secret-ok';
const BAD_URL = 'https://cdn.example.com/def/bad.jpeg?token=secret-bad';

describe('orchestratorMediaTransmitter.getFiles', () => {
  beforeEach(() => {
    h.fetchBlob.mockReset();
    h.pushError.mockReset();
  });

  it('keeps the files that loaded when one fetch fails, and counts the failure', async () => {
    h.fetchBlob.mockImplementation(async (url: string) => {
      if (url === BAD_URL) throw new TypeError('Load failed');
      return new Blob(['x'], { type: 'image/jpeg' });
    });
    orchestratorMediaTransmitter.setUrls('k', [
      { url: OK_URL, generationWorkflowId: 'wf-1' },
      { url: BAD_URL },
    ]);

    const { files, failedCount } = await orchestratorMediaTransmitter.getFiles('k');

    expect(files.map((f) => [f.file.name, f.generationWorkflowId])).toEqual([['ok.jpeg', 'wf-1']]);
    expect(failedCount).toBe(1);
    expect(h.pushError).toHaveBeenCalledTimes(1);
  });

  it('reports the error name and host, never the path or token', async () => {
    // Some browsers put the URL in a fetch error's message; it must not pass through.
    h.fetchBlob.mockRejectedValue(new DOMException(`timed out ${BAD_URL}`, 'TimeoutError'));
    orchestratorMediaTransmitter.setUrls('k', [{ url: BAD_URL }]);

    await orchestratorMediaTransmitter.getFiles('k');

    expect(h.pushError).toHaveBeenCalledTimes(1);
    const [error, opts] = h.pushError.mock.calls[0];
    expect(opts.skipDedupe).toBe(true);
    expect(opts.context).toEqual({ errorName: 'TimeoutError', host: 'cdn.example.com' });
    expect(JSON.stringify([error.message, opts])).not.toMatch(/secret|def\/bad/);
  });

  // fetchBlob returns null for a non-2xx response only when asked to with requireOk.
  it('counts a non-OK or empty response as a failure', async () => {
    h.fetchBlob.mockResolvedValue(null);
    orchestratorMediaTransmitter.setUrls('k', [{ url: OK_URL }]);

    const { files, failedCount } = await orchestratorMediaTransmitter.getFiles('k');

    expect([files.length, failedCount]).toEqual([0, 1]);
    // The generator import reads with an idle timeout, not a total cap: long videos are large.
    expect(h.fetchBlob).toHaveBeenCalledWith(OK_URL, undefined, {
      requireOk: true,
      idleTimeoutMs: MEDIA_IDLE_TIMEOUT_MS,
    });
    expect(h.pushError.mock.calls[0][1].context.errorName).toBe('NoBlob');
  });

  it('hands a generated song back unfetched, at its place in the hand-over, and fetches the rest', async () => {
    h.fetchBlob.mockResolvedValue(new Blob(['x'], { type: 'image/png' }));
    const song = {
      url: 'https://orchestration.example.com/abc/song.mp3',
      mediaType: 'audio' as const,
      generatedOutput: { workflowId: 'wf-1', blobId: 'blob-1' },
      audioMetadata: { title: 'Night Drive' },
    };
    orchestratorMediaTransmitter.setUrls('k', [{ url: OK_URL }, song]);

    const { files, songs } = await orchestratorMediaTransmitter.getFiles('k');

    expect(songs).toEqual([{ ...song, position: 1 }]);
    expect(files.map((file) => file.position)).toEqual([0]);
    expect(h.fetchBlob).toHaveBeenCalledTimes(1);
    expect(h.fetchBlob).toHaveBeenCalledWith(OK_URL, undefined, expect.anything());
  });
});

// Drag-and-drop calls getData without a catch, so a failed import must resolve, not reject.
describe('splitGeneratedSongs', () => {
  it('keeps each item at its place in the pick, songs apart from the rest', () => {
    const song = { mediaType: 'audio' as const, generatedOutput: { workflowId: 'w', blobId: 'b' } };
    const picked = [
      { url: 'a' },
      { url: 's', ...song },
      { url: 'c' },
      { url: 'u', mediaType: 'audio' as const },
    ];
    const { songs, media } = splitGeneratedSongs(picked);
    expect(songs).toEqual([{ url: 's', ...song, position: 1 }]);
    // Audio that names no output is not a song post.addSong can copy.
    expect(media.map((item) => [item.url, item.position])).toEqual([
      ['a', 0],
      ['c', 2],
      ['u', 3],
    ]);
  });
});

describe('mediaDropzoneData.getData', () => {
  it('resolves undefined and reports when the fetch fails', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network'));
    vi.stubGlobal('fetch', fetchMock);
    h.pushError.mockReset();
    try {
      const url = 'https://orchestration.civitai.com/v2/blobs/a.mp4?sig=x';
      mediaDropzoneData.setData(url, {});

      await expect(mediaDropzoneData.getData(url)).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalled();
      expect(h.pushError.mock.calls[0][1].context.errorName).toBe('TypeError');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hands a dragged output its generator ref once, and never to a later drag of the same url', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Blob(['x'], { type: 'image/jpeg' })))
    );
    try {
      const url = 'https://orchestration.civitai.com/v2/blobs/b.jpeg?sig=x';
      const ref = { workflowId: 'wf-1', blobId: 'blob-1' };
      const drop = async () => {
        const result = await mediaDropzoneData.getData(url);
        expect(result?.file).toBeInstanceOf(File);
        return result?.generatedOutput;
      };

      mediaDropzoneData.setData(url, {}, ref);
      expect(await drop()).toEqual(ref);
      expect(await drop()).toBeUndefined();

      mediaDropzoneData.setData(url, {}, ref);
      mediaDropzoneData.setData(url, {});
      expect(await drop()).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

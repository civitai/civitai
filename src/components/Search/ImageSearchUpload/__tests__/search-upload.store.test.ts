import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSearchUpload,
  SEARCH_UPLOAD_MAX_BYTES,
  searchUploadFileFromDrop,
} from '../search-upload.store';

const h = {
  upload: vi.fn(),
  prepare: vi.fn(),
  status: vi.fn(),
};
const {
  store,
  start: startSearchUpload,
  clear: clearSearchUpload,
} = createSearchUpload({
  uploadBlob: (...a) => h.upload(...a),
  prepare: (...a) => h.prepare(...a),
  status: (...a) => h.status(...a),
});

const BLOB = 'https://orchestration.civitai.com/v2/consumer/blobs/b1';
const file = (name = 'fox.png') => new File(['x'], name, { type: 'image/png' });
const upload = () => store.getState().upload;
const USER = 990000001;
const trpcError = (code: string) => Object.assign(new Error(code), { data: { code } });

beforeEach(() => {
  vi.useFakeTimers();
  h.upload.mockReset().mockResolvedValue({ url: BLOB });
  h.prepare.mockReset().mockResolvedValue({ uploadId: 'up-1' });
  h.status.mockReset().mockResolvedValue({ status: 'ready' });
});
afterEach(() => {
  clearSearchUpload();
  vi.useRealTimers();
});

describe('search upload store', () => {
  it("prepares the drop as the uploader's own image and is ready once the check passes", async () => {
    h.status.mockResolvedValueOnce({ status: 'pending' });
    startSearchUpload(file(), USER);
    await vi.waitFor(() => expect(upload()?.step).toBe('checking'));
    expect(h.prepare).toHaveBeenCalledWith({ uploadUrl: BLOB, source: { kind: 'none' } });
    await vi.advanceTimersByTimeAsync(1_500);
    await vi.waitFor(() =>
      expect(upload()).toMatchObject({ step: 'ready', uploadId: 'up-1', url: BLOB })
    );
    expect(h.status).toHaveBeenCalledTimes(2);
  });

  it('refuses a second drop while the first is still uploading or being checked', async () => {
    h.status.mockResolvedValue({ status: 'pending' });
    expect(startSearchUpload(file('a.png'), USER)).toBe(true);
    expect(startSearchUpload(file('b.png'), USER)).toBe(false);
    await vi.waitFor(() => expect(upload()?.step).toBe('checking'));
    expect(startSearchUpload(file('b.png'), USER)).toBe(false);
    expect(upload()?.fileName).toBe('a.png');
    expect(h.upload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['TOO_MANY_REQUESTS', 'busy'],
    ['NOT_FOUND', 'expired'],
    ['BAD_REQUEST', 'expired'],
    ['FORBIDDEN', 'refused'],
    ['INTERNAL_SERVER_ERROR', 'unavailable'],
  ])('tells a %s from prepare apart as %s', async (code, kind) => {
    h.prepare.mockRejectedValue(trpcError(code));
    startSearchUpload(file(), USER);
    await vi.waitFor(() => expect(upload()).toMatchObject({ step: 'error', error: kind }));
  });

  it("shows the server's refusal line for an upload its check refused", async () => {
    h.status.mockResolvedValue({ status: 'refused', message: "This image can't be used." });
    startSearchUpload(file(), USER);
    await vi.waitFor(() =>
      expect(upload()).toMatchObject({
        step: 'error',
        error: 'refused',
        message: "This image can't be used.",
      })
    );
  });

  it('tells a failed check apart from a refusal', async () => {
    h.status.mockResolvedValue({ status: 'failed', message: "We couldn't check this image." });
    startSearchUpload(file(), USER);
    await vi.waitFor(() =>
      expect(upload()).toMatchObject({ step: 'error', error: 'check-failed' })
    );
  });

  it("keeps a removed upload's late answer off the image dropped after it", async () => {
    let answer!: (v: { uploadId: string }) => void;
    h.prepare.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    h.upload.mockResolvedValueOnce({ url: `${BLOB}-old` });
    startSearchUpload(file('old.png'), USER);
    await vi.waitFor(() => expect(h.prepare).toHaveBeenCalled());
    clearSearchUpload();
    h.prepare.mockImplementationOnce(() => new Promise(() => undefined));
    startSearchUpload(file('new.png'), USER);
    answer({ uploadId: 'up-old' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(upload()).toMatchObject({ fileName: 'new.png', step: 'uploading' });
    expect(h.status).not.toHaveBeenCalled();
  });
});

describe('a drop on the search bar', () => {
  const dropOf = (...files: { name?: string; type: string; size: number }[]) =>
    searchUploadFileFromDrop({ files: files as unknown as FileList });
  const png = { type: 'image/png', size: 1_000 };

  it('takes one image of an accepted type and size', () => {
    expect(dropOf(png)).toEqual({ file: png });
  });

  it.each([
    ['type', [{ type: 'image/gif', size: 1_000 }]],
    ['size', [{ type: 'image/png', size: SEARCH_UPLOAD_MAX_BYTES + 1 }]],
    ['count', [png, png]],
  ])('says why it cannot be used: %s', (problem, files) => {
    expect(dropOf(...files)).toEqual({ problem });
  });
});

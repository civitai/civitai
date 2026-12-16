import { create } from 'zustand';
import { CONSUMER_BLOB_MAX_UPLOAD_BYTES, uploadConsumerBlob } from '~/utils/consumer-blob-upload';
import { trpcVanilla } from '~/utils/trpc';

export const SEARCH_UPLOAD_ACCEPT = ['image/jpeg', 'image/png', 'image/webp'];
const STATUS_POLL_MS = 1_500;

/** What went wrong, as the feed tells it: each has its own message under the chip. */
export type SearchUploadErrorKind = 'busy' | 'expired' | 'unavailable' | 'refused' | 'check-failed';

/** `userId`: who dropped it. Anyone else signed in on this tab never sees it (`useSearchUpload`). */
type Base = { id: number; userId: number; fileName: string; previewUrl: string };
export type SearchUpload =
  | (Base & { step: 'uploading' })
  | (Base & { step: 'checking' | 'ready'; uploadId: string; url: string })
  | (Base & { step: 'error'; error: SearchUploadErrorKind; message?: string });

/** By tRPC error code, never by message text. */
export function searchUploadErrorKind(error: unknown): SearchUploadErrorKind {
  const code = (error as { data?: { code?: string } } | undefined)?.data?.code;
  // A search already running and a reached limit share this code, and one message.
  if (code === 'TOO_MANY_REQUESTS') return 'busy';
  // Gone, past its lifetime, or not the upload the server holds: dropping it again fixes each.
  if (code === 'NOT_FOUND' || code === 'BAD_REQUEST' || code === 'PRECONDITION_FAILED')
    return 'expired';
  // Also access lost mid-session (a flag turned off), which reads the same.
  if (code === 'FORBIDDEN') return 'refused';
  return 'unavailable';
}

type SearchUploadState = { upload: SearchUpload | null };

export type SearchUploadDeps = {
  uploadBlob: (file: File) => Promise<{ url?: string | null }>;
  prepare: (input: {
    uploadUrl: string;
    source: { kind: 'none' };
  }) => Promise<{ uploadId: string }>;
  status: (input: { uploadId: string }) => Promise<{ status: string; message?: string }>;
};

export function createSearchUpload(deps: SearchUploadDeps) {
  const store = create<SearchUploadState>(() => ({ upload: null }));
  let nextId = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;

  const current = () => store.getState().upload;
  /** Updates the upload only while it is still the one `id` names: a replaced one stays replaced. */
  function update(id: number, next: (upload: SearchUpload) => SearchUpload) {
    const upload = current();
    if (upload?.id === id) store.setState({ upload: next(upload) });
  }
  const fail = (id: number, error: SearchUploadErrorKind, message?: string) =>
    update(id, (u) => ({
      id: u.id,
      userId: u.userId,
      fileName: u.fileName,
      previewUrl: u.previewUrl,
      step: 'error',
      error,
      message,
    }));

  const isBusy = (upload = current()) =>
    upload?.step === 'uploading' || upload?.step === 'checking';

  function clear() {
    clearTimeout(pollTimer);
    const upload = current();
    if (upload) URL.revokeObjectURL(upload.previewUrl);
    store.setState({ upload: null });
  }

  /**
   * Uploads `file` for `userId`, prepares it as the uploader's own image and polls its check. One at a time:
   * while one is uploading or being checked, another is refused (returns false), not swapped in.
   */
  function start(file: File, userId: number) {
    if (isBusy()) return false;
    clear();
    const id = ++nextId;
    const previewUrl = URL.createObjectURL(file);
    store.setState({ upload: { id, userId, fileName: file.name, previewUrl, step: 'uploading' } });
    void run(id, file);
    return true;
  }

  async function run(id: number, file: File) {
    let prepared: { uploadId: string; url: string };
    try {
      const blob = await deps.uploadBlob(file);
      if (!blob.url) return fail(id, 'unavailable');
      const { uploadId } = await deps.prepare({ uploadUrl: blob.url, source: { kind: 'none' } });
      prepared = { uploadId, url: blob.url };
    } catch (error) {
      return fail(id, searchUploadErrorKind(error));
    }
    update(id, (u) => ({ ...u, step: 'checking', ...prepared }));
    poll(id, prepared.uploadId);
  }

  function poll(id: number, uploadId: string) {
    if (current()?.id !== id) return;
    deps
      .status({ uploadId })
      .then((status) => {
        if (status.status === 'pending') {
          pollTimer = setTimeout(() => poll(id, uploadId), STATUS_POLL_MS);
          return;
        }
        if (status.status === 'ready')
          return update(id, (u) => (u.step === 'checking' ? { ...u, step: 'ready' } : u));
        fail(id, status.status === 'failed' ? 'check-failed' : 'refused', status.message);
      })
      .catch((error) => fail(id, searchUploadErrorKind(error)));
  }

  return { store, start, clear, isBusy };
}

/**
 * The image dropped to search with: kept in memory only, never in the URL, so a search by upload
 * cannot be shared and does not survive a reload. It lives outside any component so the upload and
 * its check carry on across the navigation a drop on the search bar starts.
 */
const searchUpload = createSearchUpload({
  uploadBlob: uploadConsumerBlob,
  prepare: (input) => trpcVanilla.imageSearchUpload.prepare.mutate(input),
  status: (input) => trpcVanilla.imageSearchUpload.status.query(input),
});
export const useSearchUploadStore = searchUpload.store;
export const startSearchUpload = searchUpload.start;
export const clearSearchUpload = searchUpload.clear;
export const isSearchUploadBusy = searchUpload.isBusy;

export const SEARCH_UPLOAD_MAX_BYTES = CONSUMER_BLOB_MAX_UPLOAD_BYTES;

/** Why a drop of files can't be searched with, each told by its own notice. */
export type SearchUploadDropProblem = 'type' | 'size' | 'count';

/** The one file a drop (or a file picker) carries that this search takes, or why it can't be used. */
export function searchUploadFileFromDrop(data: {
  files: ArrayLike<File> | null;
}): { file: File } | { problem: SearchUploadDropProblem } {
  const files = Array.from(data.files ?? []);
  if (files.length !== 1) return { problem: files.length ? 'count' : 'type' };
  const [file] = files;
  if (!SEARCH_UPLOAD_ACCEPT.includes(file.type)) return { problem: 'type' };
  if (file.size > SEARCH_UPLOAD_MAX_BYTES) return { problem: 'size' };
  return { file };
}

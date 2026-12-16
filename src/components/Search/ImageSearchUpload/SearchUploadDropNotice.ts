import type { SearchUploadDropProblem } from '~/components/Search/ImageSearchUpload/search-upload.store';
import { SEARCH_UPLOAD_MAX_BYTES } from '~/components/Search/ImageSearchUpload/search-upload.store';
import { showWarningNotification } from '~/utils/notifications';

/** Shown wherever an image is dropped or chosen to search with. */
export const SEARCH_UPLOAD_RETENTION_NOTICE =
  'Your image is kept for about 30 days, and longer if it’s searched again.';

export const SEARCH_UPLOAD_DROP_NOTICES: Record<SearchUploadDropProblem | 'busy', string> = {
  type: 'Drop a JPEG, PNG or WebP image to search with it.',
  size: `That image is too large to search with. The limit is ${
    SEARCH_UPLOAD_MAX_BYTES / 1024 / 1024
  } MB.`,
  count: 'Drop one image at a time to search with it.',
  busy: 'Your last image is still being checked. Drop this one again once it is done.',
};

export function showSearchUploadDropNotice(problem: SearchUploadDropProblem | 'busy') {
  showWarningNotification({
    title: "Can't search with that",
    message: SEARCH_UPLOAD_DROP_NOTICES[problem],
  });
}

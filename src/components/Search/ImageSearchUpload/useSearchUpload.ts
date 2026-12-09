import { useEffect } from 'react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import {
  clearSearchUpload,
  useSearchUploadStore,
} from '~/components/Search/ImageSearchUpload/search-upload.store';

/**
 * The image the signed-in user dropped to search with, or null. One dropped by someone else signed
 * in earlier on this tab is never returned, and is cleared.
 */
export function useSearchUpload() {
  const userId = useCurrentUser()?.id;
  const upload = useSearchUploadStore((state) => state.upload);
  const stale = !!upload && upload.userId !== userId;
  useEffect(() => {
    if (stale) clearSearchUpload();
  }, [stale]);
  return stale ? null : upload;
}

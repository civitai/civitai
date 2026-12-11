import { offersMoreLikeThis } from '~/components/Image/MoreLikeThisButton';
import { showSearchUploadDropNotice } from '~/components/Search/ImageSearchUpload/SearchUploadDropNotice';
import {
  searchUploadFileFromDrop,
  startSearchUpload,
} from '~/components/Search/ImageSearchUpload/search-upload.store';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

/** Spread on an element that takes a file drop itself, so the page's drop overlay stays up over it. */
export const SEARCH_UPLOAD_DROP_TARGET = { 'data-search-upload-drop': '' };
export const SEARCH_UPLOAD_DROP_TARGET_SELECTOR = '[data-search-upload-drop]';

/** Moderators only, as the upload procedures are: a flag rollout cannot offer a drop the server refuses. */
export function useDropsSearchUploadFiles() {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  return (
    !!currentUser?.isModerator &&
    offersMoreLikeThis(features) &&
    !!features.feedSearch &&
    !!features.imageSearchUpload
  );
}

/** Starts a search with the one image `data` carries, or says why it can't; true once started. */
export function startSearchWithFiles(data: { files: ArrayLike<File> | null }, userId: number) {
  const drop = searchUploadFileFromDrop(data);
  if ('problem' in drop) {
    showSearchUploadDropNotice(drop.problem);
    return false;
  }
  if (!startSearchUpload(drop.file, userId)) {
    showSearchUploadDropNotice('busy');
    return false;
  }
  return true;
}

/** As `startSearchWithFiles`, then opens the images feed. */
export function searchWithDroppedFile(
  data: { files: ArrayLike<File> | null },
  userId: number,
  push: (url: string) => unknown
) {
  if (startSearchWithFiles(data, userId)) void push('/images');
}

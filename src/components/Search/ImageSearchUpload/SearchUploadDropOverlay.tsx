import { IconPhotoSearch } from '@tabler/icons-react';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  SEARCH_UPLOAD_DROP_TARGET_SELECTOR,
  searchWithDroppedFile,
  useDropsSearchUploadFiles,
} from '~/components/Search/ImageSearchUpload/search-upload-drop';
import { SEARCH_UPLOAD_RETENTION_NOTICE } from '~/components/Search/ImageSearchUpload/SearchUploadDropNotice';
import { useCurrentUser } from '~/hooks/useCurrentUser';

// Firefox and Chrome repeat dragover every 50–350ms while a drag is held still; a drag cancelled
// outside any element of the page may send nothing at all.
const DRAG_GONE_MS = 1_000;
const LEFT_WINDOW_MS = 150;

/**
 * Lets a file dragged in from outside the page be dropped anywhere on it to search the images feed.
 * Only a drop no element of the page takes: a dropzone, file input or editor under the pointer
 * keeps it, and a drag that started on the page (an image dragged for "more like this") is never
 * one.
 */
export function SearchUploadDropOverlay() {
  const enabled = useDropsSearchUploadFiles();
  const userId = useCurrentUser()?.id;
  const router = useRouter();
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (!enabled || !userId) return;
    let fromPage = false;
    let gone: ReturnType<typeof setTimeout> | undefined;
    const hide = () => {
      clearTimeout(gone);
      setShown(false);
    };

    // Body, not window: listeners on the document (react-dropzone's) cancel every drag on the page,
    // so only here does `defaultPrevented` still mean an element took it.
    const takes = (event: DragEvent) => {
      if (fromPage || !event.dataTransfer?.types.includes('Files')) return false;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(SEARCH_UPLOAD_DROP_TARGET_SELECTOR)) return true;
      if (event.defaultPrevented) return false;
      if (target?.closest('input[type="file"]')) return false;
      return !(target instanceof HTMLElement && target.isContentEditable);
    };

    const onDragOver = (event: DragEvent) => {
      if (!takes(event)) return hide();
      clearTimeout(gone);
      gone = setTimeout(hide, DRAG_GONE_MS);
      // The search bar handles its own drop.
      if (!event.defaultPrevented) {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      }
      setShown(true);
    };
    const onDrop = (event: DragEvent) => {
      hide();
      if (!takes(event) || event.defaultPrevented || !event.dataTransfer) return;
      event.preventDefault();
      searchWithDroppedFile(event.dataTransfer, userId, router.push);
    };
    // Leaving the window has no element to enter, so no relatedTarget; Safari gives none on every
    // dragleave, so this only hides once no dragover follows.
    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget) return;
      clearTimeout(gone);
      gone = setTimeout(hide, LEFT_WINDOW_MS);
    };
    const onDragStart = () => (fromPage = true);
    const onDragEnd = () => {
      fromPage = false;
      hide();
    };

    const body = document.body;
    body.addEventListener('dragover', onDragOver);
    body.addEventListener('drop', onDrop);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('dragstart', onDragStart);
    window.addEventListener('dragend', onDragEnd);
    return () => {
      hide();
      body.removeEventListener('dragover', onDragOver);
      body.removeEventListener('drop', onDrop);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('dragstart', onDragStart);
      window.removeEventListener('dragend', onDragEnd);
    };
  }, [enabled, userId, router.push]);

  // Out of the header, whose stacking context would cap it.
  return shown ? createPortal(<SearchUploadDropOverlayView />, document.body) : null;
}

/** The overlay as drawn. Its content keeps one size at any width; only the dashed frame spans the page. */
export function SearchUploadDropOverlayView() {
  return (
    <div
      aria-hidden
      className="pointer-events-none fixed inset-0 z-[1000] bg-white/90 p-4 dark:bg-dark-7/90"
    >
      <div className="flex size-full items-center justify-center rounded-2xl border-2 border-dashed border-blue-6 bg-blue-6/5 p-4">
        <div className="flex max-w-sm flex-col items-center gap-3 text-center">
          <div className="flex size-20 items-center justify-center rounded-full bg-blue-6/15 text-blue-6">
            <IconPhotoSearch size={40} stroke={1.5} />
          </div>
          <p className="text-2xl font-bold text-black dark:text-white">Drop image to search</p>
          <p className="text-sm text-gray-7 dark:text-dark-2">
            Find images that look like this one. Release anywhere on the page.
          </p>
          <p className="text-xs text-gray-7 dark:text-dark-2">{SEARCH_UPLOAD_RETENTION_NOTICE}</p>
        </div>
      </div>
    </div>
  );
}

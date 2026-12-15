import type { HandleClientError } from '@sveltejs/kit';
import { isChunkLoadError, reloadOnceForStaleChunk } from '$lib/client/stale-chunk-reload';

// Fired by Vite when a dynamic import or CSS preload fails.
window.addEventListener('vite:preloadError', (event) => {
  if (reloadOnceForStaleChunk()) event.preventDefault();
});

export const handleError: HandleClientError = ({ error, status }) => {
  if (isChunkLoadError(error)) reloadOnceForStaleChunk();
  console.error(error);
  return { message: status === 404 ? 'Not Found' : 'Internal Error' };
};

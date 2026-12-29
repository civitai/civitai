import { expect, test, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/component-setup';
import { EdgeVideo, seamlessPlayerChunk } from '~/components/EdgeMedia/EdgeVideo';

// Its own file: next/dynamic keeps a chunk's first result for the page, and the other player tests
// need the real one.
test('a player chunk that fails to download hands the clip to today’s <video loop>', async () => {
  vi.spyOn(seamlessPlayerChunk, 'settle').mockImplementation(() =>
    Promise.reject(new TypeError('Failed to fetch dynamically imported module'))
  );
  renderWithProviders(
    <EdgeVideo
      src="https://media.test/loop.webm"
      controls
      autoPlay
      seamlessLoop={{ size: 1000 }}
      imageId={1}
    />
  );
  await vi.waitFor(() => expect(document.querySelector('video')?.loop).toBe(true));
  expect(document.querySelector('[data-seamless-proxy]')).toBeNull();
  expect(sessionStorage.getItem('seamless-loop-fallback')).toBe('true');
});

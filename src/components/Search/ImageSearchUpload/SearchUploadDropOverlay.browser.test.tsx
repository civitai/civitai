import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';

const MODERATOR = { id: 990000001, isModerator: true };
const FLAGS = { feedSearch: true, moreLikeThis: true, imageSearchUpload: true };

const { default: Router } = await import('next/router');
const { SearchUploadDropOverlay } = await import(
  '~/components/Search/ImageSearchUpload/SearchUploadDropOverlay'
);
const { clearSearchUpload, useSearchUploadStore } = await import(
  '~/components/Search/ImageSearchUpload/search-upload.store'
);
const started = () => useSearchUploadStore.getState().upload?.fileName;
const push = vi.mocked(Router.push);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const OVERLAY_TEXT = 'Drop image to search';
const image = () => new File([new Uint8Array([137, 80, 78, 71])], 'fox.png', { type: 'image/png' });

function drag(type: 'dragover' | 'drop', target: Element) {
  const data = new DataTransfer();
  data.items.add(image());
  const event = new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

async function renderPage(user: { id: number; isModerator: boolean } = MODERATOR) {
  renderWithProviders(
    <>
      <SearchUploadDropOverlay />
      <div id="drop-page" style={{ height: 200 }}>
        Some page
      </div>
      {/* An element that takes a file drop itself, as a dropzone does. */}
      <div
        id="drop-zone"
        style={{ height: 100 }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => e.preventDefault()}
      />
    </>,
    { user, flags: FLAGS }
  );
  await expect.element(page.getByText('Some page')).toBeVisible();
  return {
    page: document.getElementById('drop-page')!,
    dropzone: document.getElementById('drop-zone')!,
  };
}

// A file dragged in from outside, anywhere on the page: what the browser would otherwise open in a
// new tab.
describe('SearchUploadDropOverlay', () => {
  beforeEach(() => {
    push.mockClear();
    // The upload itself goes nowhere: only that it started is asserted.
    vi.spyOn(window, 'fetch').mockRejectedValue(new Error('offline'));
  });
  afterEach(() => {
    window.dispatchEvent(new DragEvent('dragend'));
    clearSearchUpload();
    vi.restoreAllMocks();
  });

  test('shows while a file is dragged over the page, and searches with it on drop', async () => {
    const el = await renderPage();
    expect(drag('dragover', el.page).defaultPrevented).toBe(true);
    await expect.element(page.getByText(OVERLAY_TEXT)).toBeVisible();

    expect(drag('drop', el.page).defaultPrevented).toBe(true);
    await expect.element(page.getByText(OVERLAY_TEXT)).not.toBeInTheDocument();
    expect(started()).toBe('fox.png');
    expect(push).toHaveBeenCalledWith('/images');
  });

  test('says how long the image is kept before it is dropped', async () => {
    const el = await renderPage();
    drag('dragover', el.page);
    await expect.element(page.getByText(/kept for about 30 days/)).toBeVisible();
  });

  test('leaves a drop to an element on the page that takes it', async () => {
    const el = await renderPage();
    drag('dragover', el.page);
    await expect.element(page.getByText(OVERLAY_TEXT)).toBeVisible();

    drag('dragover', el.dropzone);
    // Read well inside the overlay's own timeout, which would hide it anyway.
    await pause(100);
    expect(page.getByText(OVERLAY_TEXT).query()).toBeNull();
    drag('drop', el.dropzone);
    expect(started()).toBeUndefined();
    expect(push).not.toHaveBeenCalled();
  });

  test('ignores a drag that started on the page', async () => {
    const el = await renderPage();
    el.page.dispatchEvent(new DragEvent('dragstart', { bubbles: true }));

    expect(drag('dragover', el.page).defaultPrevented).toBe(false);
    expect(drag('drop', el.page).defaultPrevented).toBe(false);
    expect(page.getByText(OVERLAY_TEXT).query()).toBeNull();
    expect(started()).toBeUndefined();
  });

  test('takes nothing from someone who is not a moderator', async () => {
    const el = await renderPage({ id: 990000002, isModerator: false });

    expect(drag('dragover', el.page).defaultPrevented).toBe(false);
    expect(drag('drop', el.page).defaultPrevented).toBe(false);
    expect(started()).toBeUndefined();
  });
});

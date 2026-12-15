import { beforeEach, describe, expect, it, vi } from 'vitest';
import { needsReviewModeration } from '~/components/Image/ContextMenu/needsReviewModeration';
import { imageStore } from '~/store/image.store';

const APPROVE = { ids: [1], reviewAction: 'unblock' as const };
const REFUSAL = 'An image in this batch is withheld from you. Nothing was changed: 1.';

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(imageStore, 'setImage');
});

// The moderator app refuses an image withheld from this moderator: the badge must say so, and must
// not mark the image moderated.
describe('NeedsReviewBadge moderation', () => {
  it('shows the refusal and leaves the image as it was', () => {
    const notify = vi.fn();
    needsReviewModeration(1, notify).onError({ message: REFUSAL });
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0][0].error.message).toBe(REFUSAL);
    expect(imageStore.setImage).not.toHaveBeenCalled();
  });

  it.each([
    ['with counts', { restored: 1, kept: 0 }],
    ['with nothing, by an older web server', undefined],
  ])('marks the image moderated once the moderation is answered %s', (_, counts) => {
    const notify = vi.fn();
    needsReviewModeration(1, notify).onSuccess(counts, APPROVE);
    expect(notify).not.toHaveBeenCalled();
    expect(imageStore.setImage).toHaveBeenCalledExactlyOnceWith(1, {
      needsReview: null,
      ingestion: 'Scanned',
    });
  });

  it('shows a rejected image as blocked, not as scanned', () => {
    const warn = vi.fn();
    needsReviewModeration(1, vi.fn(), warn).onSuccess(
      { restored: 0, kept: 0 },
      { ids: [1], reviewAction: 'block' }
    );
    expect(warn).not.toHaveBeenCalled();
    expect(imageStore.setImage).toHaveBeenCalledExactlyOnceWith(1, {
      needsReview: null,
      ingestion: 'Blocked',
    });
  });

  it('shows an image the approval kept blocked as blocked, and says so', () => {
    const warn = vi.fn();
    needsReviewModeration(1, vi.fn(), warn).onSuccess({ restored: 0, kept: 1 }, APPROVE);
    expect(warn).toHaveBeenCalledExactlyOnceWith({ message: 'This image stays blocked.' });
    expect(imageStore.setImage).toHaveBeenCalledExactlyOnceWith(1, {
      needsReview: null,
      ingestion: 'Blocked',
    });
  });
});

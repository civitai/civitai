import { beforeEach, describe, expect, it, vi } from 'vitest';
import { showCreateStrikeResult } from '~/utils/strike-notice';

const notifications = vi.hoisted(() => ({
  showSuccessNotification: vi.fn(),
  showWarningNotification: vi.fn(),
}));
vi.mock('~/utils/notifications', () => notifications);

describe('showCreateStrikeResult', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says a strike was issued for a real strike', () => {
    expect(showCreateStrikeResult({ id: 7 })).toBe(true);
    expect(notifications.showSuccessNotification).toHaveBeenCalledWith({
      message: 'Strike has been issued',
    });
    expect(notifications.showWarningNotification).not.toHaveBeenCalled();
  });

  it('tells the moderator nothing was recorded when createStrike skipped a rate-limited strike', () => {
    expect(showCreateStrikeResult(null)).toBe(false);
    expect(notifications.showSuccessNotification).not.toHaveBeenCalled();
    expect(notifications.showWarningNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'No strike recorded',
        message: expect.stringContaining('rate limited'),
      })
    );
  });
});

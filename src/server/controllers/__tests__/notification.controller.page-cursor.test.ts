import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseNotificationCursor } from '@civitai/notifications';
import type * as NotificationFeedService from '~/server/services/notification-feed.service';

const { mockGetUserNotifications } = vi.hoisted(() => ({ mockGetUserNotifications: vi.fn() }));

vi.mock('~/server/services/notification-feed.service', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationFeedService>()),
  getUserNotifications: mockGetUserNotifications,
}));
vi.mock('~/server/utils/browsing-level', () => ({
  modelFaceReader: () => ({ site: 'com', showSfwFace: true }),
}));

import { getUserNotificationsInfiniteHandler } from '../notification.controller';

const row = (id: number) => ({
  id: 2586946400 + id,
  cursorAt: `2026-11-04T03:00:00.${String(999 - id).padStart(6, '0')}`,
});
const ctx = { user: { id: 7 } } as never;

describe('getUserNotificationsInfiniteHandler paging', () => {
  beforeEach(() => mockGetUserNotifications.mockReset());

  it('asks for one row past the page and points the cursor at the last row shown', async () => {
    mockGetUserNotifications.mockResolvedValue({ items: [row(1), row(2), row(3), row(4)] });

    const page = await getUserNotificationsInfiniteHandler({ input: { limit: 3 }, ctx });

    expect(mockGetUserNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 4, userId: 7 })
    );
    expect(page.items).toEqual([row(1), row(2), row(3)]);
    expect(parseNotificationCursor(page.nextCursor ?? '')).toEqual({
      createdAt: row(3).cursorAt,
      id: String(row(3).id),
    });
  });

  it('has no next cursor on the last page', async () => {
    mockGetUserNotifications.mockResolvedValue({ items: [row(1), row(2)] });

    const page = await getUserNotificationsInfiniteHandler({ input: { limit: 3 }, ctx });

    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBeUndefined();
  });
});

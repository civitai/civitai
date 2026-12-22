import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { describe, expect, test, vi } from 'vitest';
import type * as NotificationThumbnails from '~/components/Notifications/notification-thumbnails';

vi.mock('~/components/Notifications/notification-thumbnails', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationThumbnails>()),
  useNotificationThumbnails: () => new Map(),
}));

import { NotificationList } from './NotificationList';
import { IsClientProvider } from '~/providers/IsClientProvider';
import { renderWithProviders } from '../../../test/component-setup';

// Tester report 2026-12-20: a comment preview holding one long unbroken string
// ("+=========…") pushed the time past the row's right edge.
const threadResponse = {
  id: 1,
  type: 'new-thread-response',
  category: 'Comment',
  createdAt: new Date('2026-09-10T00:00:00Z'),
  read: false,
  details: {
    username: 'replier',
    threadType: 'article',
    threadId: 1,
    threadParentId: 9,
    commentId: 2,
    content: '+' + '='.repeat(149),
  },
} as any;

describe('NotificationList row layout', () => {
  test('a long unbroken comment preview keeps the time inside the row', async () => {
    renderWithProviders(
      <IsClientProvider>
        <div style={{ width: 360 }}>
          <NotificationList items={[threadResponse]} searchText="" onItemClick={vi.fn()} />
        </div>
      </IsClientProvider>
    );
    await vi.waitFor(() => {
      expect(
        document.body.querySelector('time'),
        `body: ${document.body.textContent}`
      ).toBeTruthy();
    });

    const row = document.body.querySelector('[data-unread]') as HTMLElement;
    const time = document.body.querySelector('time') as HTMLElement;
    expect(time.getBoundingClientRect().right).toBeLessThanOrEqual(
      row.getBoundingClientRect().right
    );
  });
});

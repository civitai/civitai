import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/db.mock';
import type { BareNotification } from '~/server/notifications/base.notifications';
import { populateNotificationDetails } from '~/server/notifications/detail-fetchers';

// As stored before the sweep kept the note only for 'other': every reason carries it.
const stored = (reason: string): BareNotification => ({
  id: 1,
  type: 'article-unpublished',
  details: { articleId: 3, articleTitle: 'T', reason, customMessage: 'moderator note' },
});

const served = async (reason: string) => {
  const n = stored(reason);
  await populateNotificationDetails([n], { site: 'com', showSfwFace: true });
  return n.details;
};

describe('article-unpublished details as served', () => {
  it('drops the moderator note from a stored row whose reason is not "other"', async () => {
    expect(await served('spam')).not.toHaveProperty('customMessage');
  });

  it('keeps the note for "other", where the author is shown it', async () => {
    expect((await served('other')).customMessage).toBe('moderator note');
  });
});

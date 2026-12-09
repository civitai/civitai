import { describe, expect, it } from 'vitest';
import { isModeratorOnlyRoute } from '~/components/AppLayout/moderator-only-routes';

describe('isModeratorOnlyRoute', () => {
  it.each([
    '/moderator',
    '/moderator/csam/[userId]',
    '/moderator/[...slug]',
    '/apps/review',
    '/apps/review/[publishRequestId]',
    '/apps/review/preview/[publishRequestId]',
  ])('matches %s', (path) => expect(isModeratorOnlyRoute(path)).toBe(true));

  it.each(['/moderators', '/apps/reviewer', '/apps', '/images', '/user/[username]/moderator'])(
    'does not match %s',
    (path) => expect(isModeratorOnlyRoute(path)).toBe(false)
  );
});

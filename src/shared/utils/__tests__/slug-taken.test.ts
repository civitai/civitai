import { describe, expect, it } from 'vitest';
import { slugTakenMessage } from '~/server/services/blocks/draft-listing-reservation';
import { isSlugTakenMessage } from '~/shared/utils/slug-taken';

/**
 * The slug-taken refusal is one contract: the page's Submit for review card recognises exactly the
 * message the server throws (`draft-listing-reservation` / `submitVersion`), and nothing else.
 */
describe('the slug-taken refusal', () => {
  it('the page recognises the server’s own message, for any slug', () => {
    for (const slug of ['todo-list', 'a1', 'app-with-many-parts'])
      expect(isSlugTakenMessage(slugTakenMessage(slug))).toBe(true);
  });

  it('and not another refusal that merely names a store slug', () => {
    expect(isSlugTakenMessage('store slug "todo-list" is reserved')).toBe(false);
    expect(isSlugTakenMessage('app todo-list is owned by another user; ask them')).toBe(false);
  });
});

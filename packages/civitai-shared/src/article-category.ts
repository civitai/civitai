/**
 * The entry in `Article.lockedProperties` that keeps the category a moderator set. The text scan still scans
 * the article but does not change its category; the moderator app's Article Lookup adds and lifts the entry.
 */
export const ARTICLE_CATEGORY_LOCK = 'systemCategoryId';

/** `lockedProperties` for anyone but a moderator: which articles a moderator recategorised is not public. */
export const withoutCategoryLock = (locks: string[]) =>
  locks.filter((lock) => lock !== ARTICLE_CATEGORY_LOCK);

/**
 * The entry in `Article.lockedProperties` that keeps the category a moderator set. The text scan skips an
 * article that carries it; the moderator app's Article Lookup adds and lifts it.
 */
export const ARTICLE_CATEGORY_LOCK = 'systemCategoryId';

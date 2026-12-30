type Category = { id: number; name: string };

/**
 * The category readers see: the one the article is listed under, else its author's pick. As in
 * `articleTagFilterSql`, so a badge never disagrees with the list it links to.
 */
export const shownArticleCategory = (article: {
  /** Undefined on a search document indexed before the field existed. */
  systemCategory?: Category | null;
  tags?: (Category & { isCategory?: boolean })[];
}): Category | undefined => article.systemCategory ?? article.tags?.find((tag) => tag.isCategory);

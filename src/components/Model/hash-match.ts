type HashMatchPage = {
  hashMatch?: { modelId: number; modelVersionId: number };
  items: { name: string }[];
};

/** The first page's file-hash hit, with the model's name for its URL; never a previous search's. */
export function hashMatchOf(page: HashMatchPage | undefined, isPlaceholderData: boolean) {
  if (!page?.hashMatch || isPlaceholderData) return undefined;
  return { ...page.hashMatch, modelName: page.items[0]?.name };
}

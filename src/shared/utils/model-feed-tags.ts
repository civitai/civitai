/** How many tags the models feed ANDs together; each one is an EXISTS on "TagsOnModels". */
export const MAX_MODEL_FEED_TAGS = 5;

/** The models feed's tag filter as names: `tagname ?? tag`, without empty or repeated names. */
export function modelFeedTagNames({ tag, tagname }: { tag?: string | string[]; tagname?: string }) {
  const names = tagname !== undefined ? [tagname] : Array.isArray(tag) ? tag : [tag];
  return [...new Set(names.filter((name): name is string => !!name))];
}

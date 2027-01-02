import { describe, expect, it } from 'vitest';
import { articleQueryParamSchema } from '~/components/Article/article.utils';
import { imagesQueryParamSchema } from '~/components/Image/image-query-params';
import { modelQueryParamSchema } from '~/components/Model/model.utils';
import { postQueryParamSchema } from '~/components/Post/post.utils';
import {
  ARTICLE_FEED_PARAMS,
  IMAGE_FEED_PARAMS,
  MODEL_FEED_PARAMS,
  POST_FEED_PARAMS,
} from '~/server/bot-cache/bot-cache-routes';

/**
 * The feed-filter lists in `bot-cache-routes` are hand copies of these schemas' keys: that module is
 * read by the proxy on every request and imports nothing. This keeps each copy equal to its schema,
 * so a new feed filter fails here until the list names it too.
 */
const sorted = (keys: readonly string[]) => [...keys].sort();

describe('bot-cache feed-filter lists match their schemas', () => {
  it.each([
    ['IMAGE_FEED_PARAMS', IMAGE_FEED_PARAMS, imagesQueryParamSchema.shape],
    ['MODEL_FEED_PARAMS', MODEL_FEED_PARAMS, modelQueryParamSchema.shape],
    ['POST_FEED_PARAMS', POST_FEED_PARAMS, postQueryParamSchema.shape],
    ['ARTICLE_FEED_PARAMS', ARTICLE_FEED_PARAMS, articleQueryParamSchema.shape],
  ] as const)('%s', (_, list, shape) => {
    expect(Object.keys(shape).length, 'the schema has keys').toBeGreaterThan(0);
    expect(new Set(list).size, 'no duplicates in the list').toBe(list.length);
    expect(sorted(list)).toEqual(sorted(Object.keys(shape)));
  });
});

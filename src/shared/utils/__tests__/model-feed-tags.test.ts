import { describe, expect, it } from 'vitest';
import { getAllModelsSchema } from '~/server/schema/model.schema';
import {
  MAX_MODEL_FEED_TAGS,
  modelFeedTagNames,
  modelFeedTagParam,
} from '~/shared/utils/model-feed-tags';

describe('modelFeedTagNames', () => {
  it('reads one tag or several, without empty or repeated names', () => {
    expect(modelFeedTagNames({ tag: 'anime' })).toEqual(['anime']);
    expect(modelFeedTagNames({ tag: ['anime', '', 'style', 'anime'] })).toEqual(['anime', 'style']);
    expect(modelFeedTagNames({ tag: '' })).toEqual([]);
    expect(modelFeedTagNames({})).toEqual([]);
  });

  it('lets a present tagname win over tag, even an empty one', () => {
    expect(modelFeedTagNames({ tag: ['anime', 'style'], tagname: 'cats' })).toEqual(['cats']);
    expect(modelFeedTagNames({ tag: ['anime', 'style'], tagname: '' })).toEqual([]);
  });
});

describe('modelFeedTagParam', () => {
  it('turns a URL with too many or repeated tags into a list the feed accepts', () => {
    const tags = modelFeedTagParam.parse(['a', 'a', 'b', 'c', 'd', 'e', 'f']);
    expect(tags).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(tags).toHaveLength(MAX_MODEL_FEED_TAGS);
    expect(getAllModelsSchema.safeParse({ tag: tags }).success).toBe(true);
  });

  it('passes one tag through', () => {
    expect(modelFeedTagParam.parse('anime')).toBe('anime');
  });
});

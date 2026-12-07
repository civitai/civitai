import { describe, expect, it } from 'vitest';
import { modelsEndpointSchema } from '~/server/schema/model.schema';
import { modelFeedTagNames } from '~/shared/utils/model-feed-tags';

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

describe('/api/v1/models', () => {
  it('keeps its public contract of one tag', () => {
    expect(modelsEndpointSchema.safeParse({ tag: 'anime' }).success).toBe(true);
    expect(modelsEndpointSchema.safeParse({ tag: ['anime', 'style'] }).success).toBe(false);
  });
});

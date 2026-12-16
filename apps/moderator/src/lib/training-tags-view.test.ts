import { describe, expect, it } from 'vitest';
import { TRAINING_TAGS_VIEW, trainingTagsView } from './training-tags-view';

const header = (tags: Record<string, number>, extra: Record<string, unknown> = {}) => ({
  ss_tag_frequency: JSON.stringify({ '10_set': tags }),
  ss_dataset_dirs: JSON.stringify({ '10_set': { n_repeats: 10, img_count: 3 } }),
  ...extra,
});

describe('trainingTagsView', () => {
  it('tells nothing stored apart from too large to read', () => {
    expect(trainingTagsView(null, null).status).toBe('no-header');
    expect(trainingTagsView(null, TRAINING_TAGS_VIEW.maxStoredBytes + 1).status).toBe('too-large');
    expect(trainingTagsView(null, 4).status).toBe('no-header');
  });

  it('sends the top tags only, and up to the match bound for a filter', () => {
    const tags = Object.fromEntries(
      Array.from({ length: 700 }, (_, i) => [`tag ${String(i).padStart(3, '0')}`, 700 - i])
    );
    const top = trainingTagsView(header(tags), 1000);
    expect(top.status).toBe('ok');
    expect(top.tags).toHaveLength(TRAINING_TAGS_VIEW.topTags);
    expect(top.distinctTags).toBe(700);
    expect(top.matches).toBeNull();

    const found = trainingTagsView(header(tags), 1000, ' TAG 6');
    expect(found.matches).toBe(100);
    expect(found.tags.every((t) => t.tag.startsWith('tag 6'))).toBe(true);

    expect(trainingTagsView(header(tags), 1000, 'tag').tags).toHaveLength(
      TRAINING_TAGS_VIEW.matchedTags
    );
    expect(trainingTagsView(header(tags), 1000, 't').matches).toBeNull();
  });

  it('lists other keys without the tag keys, and only the last segment of path-like values', () => {
    const view = trainingTagsView(
      header({ a: 1 }, { ss_output_name: 'C:\\Users\\me\\out\\model', ss_epoch: '4', ss_seed: 7 }),
      1000
    );
    expect(view.otherKeys).toEqual([
      { key: 'ss_epoch', value: '4' },
      { key: 'ss_output_name', value: 'model' },
      { key: 'ss_seed', value: '7' },
    ]);
  });

  it('caps other keys and their values', () => {
    const extra = Object.fromEntries(
      Array.from({ length: TRAINING_TAGS_VIEW.otherKeys + 5 }, (_, i) => [`k${i}`, 'v'.repeat(400)])
    );
    const view = trainingTagsView(header({ a: 1 }, extra), 1000);
    expect(view.otherKeys).toHaveLength(TRAINING_TAGS_VIEW.otherKeys);
    expect(view.otherKeys[0].value).toHaveLength(TRAINING_TAGS_VIEW.otherValueLength);
    expect(view.otherKeysTruncated).toBe(true);
  });
});

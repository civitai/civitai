import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearRecentModels,
  removeRecentModel,
  trackRecentModel,
  useRecentModelsStore,
} from '~/store/recent-models.store';

const ids = () => useRecentModelsStore.getState().ids;

beforeEach(() => {
  clearRecentModels();
});

describe('recent models store', () => {
  it('puts the latest view first', () => {
    trackRecentModel(1);
    trackRecentModel(2);
    expect(ids()).toEqual([2, 1]);
  });

  it('moves a model viewed again to the front instead of repeating it', () => {
    trackRecentModel(1);
    trackRecentModel(2);
    trackRecentModel(1);
    expect(ids()).toEqual([1, 2]);
  });

  it('keeps the twelve latest', () => {
    for (let id = 1; id <= 14; id++) trackRecentModel(id);
    expect(ids()).toEqual([14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  });

  it('removes one model, or all of them', () => {
    [1, 2, 3].forEach(trackRecentModel);
    removeRecentModel(2);
    expect(ids()).toEqual([3, 1]);
    clearRecentModels();
    expect(ids()).toEqual([]);
  });
});

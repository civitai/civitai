import { describe, expect, it } from 'vitest';
import {
  isStuck,
  NotStuck,
  repairedGallerySettings,
} from '~/server/utils/sfw-only-gallery-level-repair';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

const stuck = {
  sfwOnly: false,
  minor: false,
  poi: false,
  gallerySettings: { level: sfwBrowsingLevelsFlag, users: [7], tags: [9], images: [] },
};

describe('repair of the gallery cap SFW-only left behind', () => {
  it('drops the level and keeps the rest of the gallery settings', () => {
    expect(repairedGallerySettings(stuck)).toEqual({
      gallerySettings: { users: [7], tags: [9], images: [] },
    });
  });

  it.each([
    ['still SFW-only', { sfwOnly: true }],
    ['a minor', { minor: true }],
    ['a real person', { poi: true }],
    ['at a level the owner chose', { gallerySettings: { level: 1 } }],
    ['with no level', { gallerySettings: {} }],
    ['with no gallery settings', { gallerySettings: null }],
  ])('leaves a model %s alone', (_label, change) => {
    const row = { ...stuck, ...change };
    expect(isStuck(row)).toBe(false);
    expect(() => repairedGallerySettings(row)).toThrow(NotStuck);
  });

  it('refuses a model gone since the read', () => {
    expect(() => repairedGallerySettings(null)).toThrow(NotStuck);
  });
});

import { describe, expect, it } from 'vitest';
import { getInfiniteImagesSchema } from '~/server/schema/image.schema';

const withIds = (n: number) => ({ ids: Array.from({ length: n }, (_, i) => i + 1) });

// Not IMAGE_IDS_BATCH_MAX (100): sticker-book parses up to 200 ids here, and a lower cap fails the whole book.
describe('getInfiniteImagesSchema ids cap', () => {
  it('accepts the 200 ids the sticker book can send', () => {
    expect(getInfiniteImagesSchema.safeParse(withIds(200)).success).toBe(true);
  });

  it('refuses more, since an ids query is served by raw SQL', () => {
    expect(getInfiniteImagesSchema.safeParse(withIds(201)).success).toBe(false);
  });
});

// Every id here binds to a Postgres int4 column. One past int4 used to pass the schema and fail in
// Prisma ("Unable to fit integer value ... into an INT4"), so image.getInfinite answered 500, not 400.
describe('getInfiniteImagesSchema int4 ids', () => {
  const scalarIds = [
    'collectionId',
    'collectionTagId',
    'modelId',
    'modelVersionId',
    'model3dId',
    'postId',
    'userId',
    'hubId',
    'imageId',
    'reviewId',
    'remixOfId',
  ];
  const arrayIds = [
    'prioritizedUserIds',
    'tags',
    'techniques',
    'tools',
    'excludedTagIds',
    'excludedUserIds',
    'ids',
    'postIds',
  ];
  const withValue = (field: string, value: number) =>
    getInfiniteImagesSchema.safeParse({ [field]: arrayIds.includes(field) ? [value] : value });

  describe.each([...scalarIds, ...arrayIds])('%s', (field) => {
    it.each([
      ['the int4 maximum', 2147483647],
      ['the int4 minimum', -2147483648],
      ['an ordinary id', 42],
    ])('accepts %s', (_, value) => {
      expect(withValue(field, value).success).toBe(true);
    });

    it.each([
      ['one past the int4 maximum', 2147483648],
      ['one past the int4 minimum', -2147483649],
      ['a 64-bit-sized id', 954968417486564700],
      ['a fraction', 1.5],
    ])('refuses %s', (_, value) => {
      const result = withValue(field, value);
      expect(result.success).toBe(false);
      // The refusal names this field, not some other input the parse tripped on.
      const paths = result.error?.issues.map((issue) => issue.path) ?? [];
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths)
        expect(path).toEqual(arrayIds.includes(field) ? [field, 0] : [field]);
    });
  });
});

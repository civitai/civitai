import { describe, expect, it } from 'vitest';
import { NsfwLevel } from '~/server/common/enums';
import { shapeComicHit } from '~/server/services/site-search.service';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

// The comic cover rule, the one piece of site search's Node shaping still in the app (the semantic
// comic search applies it). The route's own shaping is the Go feed service's (shape.go, TestShapeHits).
describe('shapeComicHit', () => {
  const cover = 'https://image.test/cover.jpeg';
  const hits = [
    { id: 1, coverImageUrl: cover, coverImageNsfwLevel: NsfwLevel.R },
    { id: 2, coverImageUrl: cover, coverImageNsfwLevel: NsfwLevel.PG },
    { id: 3, coverImageUrl: cover, coverImageNsfwLevel: null },
    { id: 4, coverImageUrl: cover, coverImageNsfwLevel: NsfwLevel.PG | NsfwLevel.R },
    { id: 5, coverImageUrl: cover, coverImageNsfwLevel: NsfwLevel.PG | NsfwLevel.PG13 },
  ];
  const covers = (shaped: Record<string, unknown>[]) => shaped.map((hit) => hit.coverImageUrl);

  it('under a cap, keeps a cover only when every level it carries is inside the cap (unrated: none)', () => {
    expect(covers(hits.map((hit) => shapeComicHit(hit, sfwBrowsingLevelsFlag)))).toEqual([
      undefined,
      cover,
      undefined,
      undefined,
      cover,
    ]);
  });

  it('under a cap, drops the highlight copy of a cover it drops, and keeps the rest of the copy', () => {
    const shaped = shapeComicHit(
      { id: 6, coverImageNsfwLevel: NsfwLevel.R, _formatted: { coverImageUrl: cover, name: 'C' } },
      sfwBrowsingLevelsFlag
    );
    expect(shaped).toEqual({ id: 6, coverImageNsfwLevel: NsfwLevel.R, _formatted: { name: 'C' } });
  });

  it('without a cap, returns every hit unchanged', () => {
    for (const hit of hits) expect(shapeComicHit(hit, undefined)).toBe(hit);
  });
});

import { describe, expect, it } from 'vitest';
import { toggleLevel } from '~/components/Challenge/ContentRatingSelect';
import { NsfwLevel } from '~/server/common/enums';
import { upsertChallengeBaseSchema } from '~/server/schema/challenge.schema';

const accepted = (allowedNsfwLevel: number) =>
  upsertChallengeBaseSchema.shape.allowedNsfwLevel.safeParse(allowedNsfwLevel).success;

/** A challenge saved before the level cap can hold the Blocked bit (63); an edit must lower it. */
describe('toggleLevel on a mask saved before the cap', () => {
  it('the saved mask itself is refused (control)', () => {
    expect(accepted(63)).toBe(false);
  });

  it.each([NsfwLevel.PG, NsfwLevel.R, NsfwLevel.XXX])(
    'unticking level %i lowers it to a mask the schema accepts',
    (level) => {
      const next = toggleLevel(63, level, false);
      expect(next).not.toBeNull();
      expect(next! & NsfwLevel.Blocked).toBe(0);
      expect(accepted(next!)).toBe(true);
    }
  );

  it('re-ticking an offered level also drops Blocked', () => {
    const next = toggleLevel(63, NsfwLevel.PG, true);
    expect(next).toBe(31);
    expect(accepted(next!)).toBe(true);
  });

  it('keeps the last level rather than clearing the mask', () => {
    expect(toggleLevel(NsfwLevel.PG, NsfwLevel.PG, false)).toBeNull();
  });
});

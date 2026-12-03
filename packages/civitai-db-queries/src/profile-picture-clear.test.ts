import { describe, expect, it } from 'vitest';
import { servablePictureSql, servablePictureTextFor } from './profile-picture-clear.db';
import { compileHarness } from './test/harness';
import { KNIGHTS_VOTE_NSFW_LEVEL_REASON } from '@civitai/shared/new-order';
import { OWNER_HIDDEN_REVIEWS } from '@civitai/shared/owner-hidden-reviews';

const { db } = compileHarness();

describe('servablePictureSql', () => {
  it('binds each placeholder of the owner form to its parameter, never inlined', () => {
    const { sql, parameters } = servablePictureSql('owner').compile(db);
    expect(parameters).toEqual([
      OWNER_HIDDEN_REVIEWS,
      KNIGHTS_VOTE_NSFW_LEVEL_REASON,
      'permanent',
      'permanent',
      60,
    ]);
    expect(sql).not.toContain(KNIGHTS_VOTE_NSFW_LEVEL_REASON);
    expect(sql.match(/\$\d+/g)).toHaveLength(
      servablePictureTextFor('owner').match(/\$\d+/g)!.length
    );
  });

  it('binds no owner-hidden list in the other form, which hides every hold', () => {
    const { sql, parameters } = servablePictureSql('other').compile(db);
    expect(parameters).toEqual([KNIGHTS_VOTE_NSFW_LEVEL_REASON, 'permanent', 'permanent', 60]);
    expect(sql).toMatch(/"needsReview" IS NULL\s+AND \(/);
  });

  it.each(['i.id = $1', 'i.id = $6', 'i.id = $0'])(
    'throws on %s, a placeholder with no parameter',
    (text) => {
      expect(() => servablePictureSql('owner', text)).toThrow('has no parameter');
    }
  );

  it('accepts a placeholder that has one (control)', () => {
    expect(servablePictureSql('owner', 'i.id = $5').compile(db).parameters).toEqual([60]);
  });
});

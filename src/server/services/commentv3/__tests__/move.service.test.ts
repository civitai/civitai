import { describe, expect, it, vi } from 'vitest';
import { assertMoveAllowed, type MoveChecks } from '~/server/services/commentv3/move.service';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

const from = { entityType: 'article', entityId: 1 };
const to = { entityType: 'article', entityId: 2 };
const row = (id: number, userId: number, deleted = false) => ({
  id,
  userId,
  deletedAt: deleted ? new Date() : null,
  locked: false,
  replyToId: null,
});
const features = {} as FeatureAccess;

type Surface = ReturnType<MoveChecks['surface']>;
const checks = (source: Surface, target: Surface, blocked: number[] = []): MoveChecks => ({
  surface: (entityType) => (entityType === 'source' ? source : target),
  ownerOf: async () => 99,
  assertNotBlocked: async (userId, ownerId) => {
    if (ownerId === 99 && blocked.includes(userId)) throw new Error('blocked');
  },
});
const refuse = (when: (id: number, ctx: { user?: { id: number } }) => boolean) =>
  vi.fn(async (id: number, ctx: { user?: { id: number } }) => {
    if (when(id, ctx)) throw new Error('nope');
  });
const move = (rows = [row(1, 10), row(2, 11), row(3, 12, true)]) => ({
  from: { ...from, entityType: 'source' },
  to,
  rows,
});

describe('assertMoveAllowed', () => {
  it('passes when the source is public and every live author could post on the target', async () => {
    const assertWritable = vi.fn(async () => undefined);
    await expect(
      assertMoveAllowed(move(), features, checks({}, { assertWritable }))
    ).resolves.toBeUndefined();
    // Checked as each live author, never as a moderator; the deleted comment's author is skipped.
    expect(assertWritable.mock.calls.map(([, ctx]) => ctx.user)).toEqual([
      { id: 10, isModerator: false },
      { id: 11, isModerator: false },
    ]);
  });

  it('refuses a source that is not visible signed out', async () => {
    const assertVisible = refuse((_, ctx) => !ctx.user);
    await expect(
      assertMoveAllowed(move(), features, checks({ assertVisible }, {}))
    ).rejects.toThrow(/source section is not visible signed out/);
  });

  it('refuses a target an author could not see, write to, or post on', async () => {
    await expect(
      assertMoveAllowed(
        move(),
        features,
        checks({}, { assertVisible: refuse((_, c) => c.user?.id === 11) })
      )
    ).rejects.toThrow(/target is not visible to author 11/);
    await expect(
      assertMoveAllowed(move(), features, checks({}, { assertWritable: refuse(() => true) }))
    ).rejects.toThrow(/target is not writable for author 10/);
    await expect(
      assertMoveAllowed(move(), features, checks({}, { assertOpen: refuse(() => true) }))
    ).rejects.toThrow(/target is not writable/);
  });

  it('refuses when a live author is in a block with the target owner, but not a deleted one', async () => {
    await expect(assertMoveAllowed(move(), features, checks({}, {}, [11]))).rejects.toThrow(
      /author 11 and the target owner are blocked/
    );
    await expect(
      assertMoveAllowed(move(), features, checks({}, {}, [12]))
    ).resolves.toBeUndefined();
  });
});

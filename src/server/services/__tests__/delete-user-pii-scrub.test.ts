import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { userFollowsCache } from '~/server/redis/caches';
import type * as RecipeRunner from '@civitai/db-queries/recipe-runner';

// The account path revokes run authorizations through Kysely; this suite has no runner table.
vi.mock('@civitai/db-queries/recipe-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof RecipeRunner>()),
  revokeRunnerAuthorizations: vi.fn(async () => 0),
}));

const flipt = vi.hoisted(() => ({
  isFlipt: vi.fn<(flag?: string) => Promise<boolean>>(async () => false),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isFlipt: flipt.isFlipt,
}));

/**
 * Account deletion is a SOFT delete, so no FK cascade fires and nothing is removed for
 * free. Measured on prod before this change, across 1,330,849 deleted accounts:
 * 733,857 still carried `name`, 157,633 a Stripe `customerId`, 192,791 a UserProfile row.
 *
 * These assertions exist to keep that set scrubbed. If one fails, the account is leaking
 * personal data again — do not relax it without saying what replaced it.
 *
 * Scope: this covers NEW deletions only. The historical rows above are untouched by this
 * file and by the change it guards; they are the GDPR backfill's job. And `customerId` is
 * deliberately left in place here — see the webhook test below for why.
 */

import * as UserService from '~/server/services/user.service';

const USER_ID = 42;

const MODERATOR_ID = 7;
const deleteUser = (actorId = MODERATOR_ID, reason?: 'erasure' | 'moderation') =>
  UserService.deleteUser({ id: USER_ID, username: 'gone', actorId, reason } as Parameters<
    typeof UserService.deleteUser
  >[0]);

/**
 * The write paths this scan covers, named explicitly. `dbMock.dbWrite` is a proxy that
 * materialises delegates on access, so Object.keys() over it enumerates NOTHING — a scan
 * written that way returns [] for every input and the guard below passes forever. That was
 * tried; the CONTROL tests are what caught it. Add a path here if a new one appears.
 */
const WRITE_PATHS = [
  () => ['dbWrite.user.update', dbMock.dbWrite.user.update] as const,
  () => ['dbWrite.user.updateMany', dbMock.dbWrite.user.updateMany] as const,
  () => ['dbWrite.$executeRaw', dbMock.dbWrite.$executeRaw] as const,
  () => ['dbWrite.$executeRawUnsafe', dbMock.dbWrite.$executeRawUnsafe] as const,
  // UPDATE ... RETURNING goes through the query methods, and user.service.ts uses them.
  () => ['dbWrite.$queryRaw', dbMock.dbWrite.$queryRaw] as const,
  () => ['dbWrite.$queryRawUnsafe', dbMock.dbWrite.$queryRawUnsafe] as const,
  () => ['dbWrite.user.upsert', dbMock.dbWrite.user.upsert] as const,
];
// NOT covered: pgDbWrite and kyselyWrite (which runs over it), and user.updateManyAndReturn.
// Writes inside an interactive $transaction ARE covered: the shared mock runs the callback
// against dbMock.dbWrite, so a `tx.user.update` lands on the paths above. Add a path above
// if one of the uncovered ones starts writing customerId.

/** Labels of the covered dbWrite calls whose arguments mention `needle`. */
const dbWriteCallsMentioning = (needle: string) => {
  const hits: string[] = [];
  for (const get of WRITE_PATHS) {
    const [label, fn] = get();
    const calls = (fn as unknown as { mock?: { calls?: unknown[][] } })?.mock?.calls ?? [];
    for (const call of calls) {
      // BigInt-safe, and no silent fallback: String(call) turns an object into
      // "[object Object]", which would drop the needle and report a false absence.
      const serialized = JSON.stringify(call, (_k, v) =>
        typeof v === 'bigint' ? v.toString() : v
      );
      if (serialized?.includes(needle)) hits.push(label);
    }
  }
  return hits;
};

/** Index of the soft delete in user.update.mock.calls: the write that carries deletedAt. */
const scrubIndex = () =>
  dbMock.dbWrite.user.update.mock.calls.findIndex(
    ([arg]) => (arg as { data?: { deletedAt?: unknown } })?.data?.deletedAt instanceof Date
  );
const SCRUBBED = {
  deletedAt: expect.any(Date),
  email: null,
  username: null,
  name: null,
  paddleCustomerId: null,
  image: null,
  profilePictureId: null,
  subscriptionId: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  dbMock.dbWrite.user.findFirst.mockResolvedValue({ id: USER_ID, meta: {} });
  dbMock.dbWrite.user.update.mockResolvedValue({});
  dbMock.dbWrite.model.updateMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.account.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.session.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.userEngagement.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.userProfile.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.dbWrite.userLink.deleteMany.mockResolvedValue({ count: 0 });
  vi.spyOn(userFollowsCache, 'bust').mockResolvedValue(undefined);
});

describe('deleteUser — what the soft delete scrubs', () => {
  it('scrubs this account', async () => {
    await deleteUser();

    // The write that nulls name, email, username and the payment pointers. 733,857 deleted
    // accounts carried a name, ~490k shaped "First Last"; nothing displays it, so a survivor is
    // pure retained PII.
    expect(dbMock.dbWrite.user.update).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: expect.objectContaining(SCRUBBED),
    });
  });

  it('deletes the UserProfile row', async () => {
    await deleteUser();

    // Holds bio, location and showcase. deleteMany, not delete: most accounts have no
    // row and `delete` throws on a miss.
    expect(dbMock.dbWrite.userProfile.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER_ID },
    });
  });

  it('deletes every UserLink row', async () => {
    await deleteUser();

    expect(dbMock.dbWrite.userLink.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER_ID },
    });
  });

  it('soft-deletes and removes the profile and links INSIDE one transaction', async () => {
    await deleteUser();

    // Outside it they stop being atomic with the soft delete: a failure between the two
    // leaves an account that is deleted with its profile live, or intact with it gone.
    // Identity against the delegate's own return value — prisma builds every element of
    // the array eagerly, so what lands in it is that PROMISE, not its result.
    const [ops] = dbMock.dbWrite.$transaction.mock.calls[0] as [unknown[]];
    expect(ops).toContain(dbMock.dbWrite.userProfile.deleteMany.mock.results[0].value);
    expect(ops).toContain(dbMock.dbWrite.userLink.deleteMany.mock.results[0].value);
    // The soft delete itself too: without this, awaiting it outside the array passed every test
    // here, including the ones that say "inside the transaction".
    expect(ops).toContain(dbMock.dbWrite.user.update.mock.results[scrubIndex()].value);
  });
});

describe('deleteUser — the account it acts on', () => {
  it('writes the meta inside the transaction, keeping what was there', async () => {
    dbMock.dbWrite.user.findFirst.mockResolvedValue({ id: USER_ID, meta: { kept: 1 } });
    await deleteUser();

    expect(dbMock.dbWrite.user.update).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: {
        ...SCRUBBED,
        meta: { kept: 1, imageRemoval: 'immediate', accountDeletedBy: 'moderator' },
      },
    });
    const [ops] = dbMock.dbWrite.$transaction.mock.calls[0] as [unknown[]];
    expect(ops).toContain(dbMock.dbWrite.user.update.mock.results[0].value);
  });

  it('records a self-delete as one, which takes the source uploads of copied images', async () => {
    await deleteUser(USER_ID);

    expect(dbMock.dbWrite.user.update).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: expect.objectContaining({
        meta: expect.objectContaining({ accountDeletedBy: 'self' }),
      }),
    });
  });

  it.each([
    ['erasure', 'erasure'],
    ['moderation', 'moderator'],
  ] as const)("records a moderator's %s delete as %s", async (reason, recorded) => {
    await deleteUser(MODERATOR_ID, reason);

    expect(dbMock.dbWrite.user.update).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: expect.objectContaining({
        meta: expect.objectContaining({ accountDeletedBy: recorded }),
      }),
    });
  });

  it('scrubs the account the lookup found, not the id it was given', async () => {
    const FOUND = USER_ID + 1;
    dbMock.dbWrite.user.findFirst.mockResolvedValue({ id: FOUND, meta: {} });
    await deleteUser();

    expect(dbMock.dbWrite.model.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: FOUND } })
    );
    expect(dbMock.dbWrite.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: FOUND } })
    );
  });
});

describe('deleteUser — payment-provider ids', () => {
  it('nulls paddleCustomerId inside the transaction, as part of the soft delete', async () => {
    await deleteUser();

    // Atomic with the soft delete, so no later failure can leave it behind. This does mean
    // cancelSubscriptionPlan's no-row fallback, which reads the id, cannot fire on a deletion;
    // moving the null after the cancels was tried and reverted, because with seven live Paddle
    // subscriptions it bought a live API call per deletion for almost nothing to cancel.
    const [ops] = dbMock.dbWrite.$transaction.mock.calls[0] as [unknown[]];
    expect(ops).toContain(dbMock.dbWrite.user.update.mock.results[scrubIndex()].value);
  });

  it('nulls subscriptionId inside the transaction, with the soft delete', async () => {
    await deleteUser();

    // 3,339 already-deleted accounts still held one when this shipped: a pointer to the
    // subscription, hence the customer, hence charges carrying receipt_email. Nulling
    // paddleCustomerId above does not close it.
    expect(dbWriteCallsMentioning('subscriptionId')).toEqual(['dbWrite.user.update']);
    expect(
      (dbMock.dbWrite.user.update.mock.calls[scrubIndex()][0] as { data: Record<string, unknown> })
        .data.subscriptionId
    ).toBeNull();

    // Atomic with the soft delete. In the post-transaction tail it would be skippable, which
    // is the defect #4978 exists to fix.
    const [ops] = dbMock.dbWrite.$transaction.mock.calls[0] as [unknown[]];
    expect(ops).toContain(dbMock.dbWrite.user.update.mock.results[scrubIndex()].value);
  });

  it('CONTROL: the scan reports nothing for subscriptionId when the delete does not write it', () => {
    // A BLEED control, not a visibility one: it shows the ['dbWrite.user.update'] above comes
    // from the call deleteUser makes rather than from mock state left by an earlier test.
    // That the scan can SEE a $executeRaw write at all is a different property, carried by
    // the tagged-raw-SQL control further down.
    expect(dbWriteCallsMentioning('subscriptionId')).toEqual([]);
  });

  it('does NOT purge the Stripe customerId — deleting it breaks our own webhook', async () => {
    await deleteUser();

    // Deliberate, and the reason is not local to this file, so read it before "fixing" it:
    // deleteUser's own cancelSubscription calls stripe.subscriptions.del, and the resulting
    // customer.subscription.deleted is resolved by findFirst({ where: { customerId } }) in
    // upsertSubscription, which throws before reaching either customerSubscription.delete
    // below it, so Stripe retries the webhook for days.
    //
    // The GDPR scrub purges it instead, and must scrub Stripe FIRST: once the id is gone the
    // customer record cannot be found again.
    //
    // Every path in WRITE_PATHS, not just user.update: a raw-SQL or updateMany purge
    // reintroduces the identical webhook break, and reaching for raw SQL to null a column is
    // an ordinary thing to do. Each path has a CONTROL test below proving the scan can see it,
    // so this zero is a measured absence rather than a selector that matches nothing.
    expect(dbWriteCallsMentioning('customerId')).toEqual([]);
  });

  it('CONTROL: the scan sees a customerId write via user.update', () => {
    // An empty-array assertion is the shape that passes forever when the selector is broken,
    // so the zero above is only worth anything with these beside it. Not hypothetical: the
    // first version of this scan walked Object.keys(dbMock.dbWrite), which enumerates nothing
    // on a proxy, and returned [] for every input.
    void dbMock.dbWrite.user.update({ where: { id: USER_ID }, data: { customerId: null } });

    expect(dbWriteCallsMentioning('customerId')).toEqual(['dbWrite.user.update']);
  });

  it('CONTROL: the scan sees a customerId write via raw SQL', () => {
    // The route someone would actually reach for to null a column, and the one a user.update
    // assertion cannot see.
    void dbMock.dbWrite.$executeRawUnsafe('UPDATE "User" SET "customerId" = NULL WHERE id = 1');

    expect(dbWriteCallsMentioning('customerId')).toEqual(['dbWrite.$executeRawUnsafe']);
  });

  it('CONTROL: the scan sees a customerId write via updateMany', () => {
    void dbMock.dbWrite.user.updateMany({ where: { id: USER_ID }, data: { customerId: null } });

    expect(dbWriteCallsMentioning('customerId')).toEqual(['dbWrite.user.updateMany']);
  });

  it('CONTROL: the scan still sees customerId when a BigInt is in the same call', () => {
    // JSON.stringify throws on a BigInt. The previous fallback, String(call), turned the whole
    // argument into "[object Object]" and dropped the needle — a false absence, not a failure.
    void dbMock.dbWrite.user.update({
      where: { id: 1n as never },
      data: { customerId: null },
    } as never);

    expect(dbWriteCallsMentioning('customerId')).toEqual(['dbWrite.user.update']);
  });

  it('CONTROL: the scan sees a customerId write via $queryRawUnsafe', () => {
    void dbMock.dbWrite.$queryRawUnsafe('UPDATE "User" SET "customerId" = NULL RETURNING id');

    expect(dbWriteCallsMentioning('customerId')).toEqual(['dbWrite.$queryRawUnsafe']);
  });

  it('CONTROL: the scan sees a customerId write via tagged $queryRaw', () => {
    void dbMock.dbWrite.$queryRaw(['UPDATE "User" SET "customerId" = NULL RETURNING id'] as never);

    expect(dbWriteCallsMentioning('customerId')).toEqual(['dbWrite.$queryRaw']);
  });

  it('CONTROL: the scan sees a customerId write via upsert', () => {
    void dbMock.dbWrite.user.upsert({
      where: { id: USER_ID },
      create: { customerId: null },
      update: { customerId: null },
    } as never);

    expect(dbWriteCallsMentioning('customerId')).toEqual(['dbWrite.user.upsert']);
  });

  it('CONTROL: the scan sees a customerId write inside an interactive $transaction', async () => {
    // Only true because the shared mock runs the callback. A test-local override returning
    // its argument unrun used to hide exactly this route.
    await dbMock.dbWrite.$transaction(async (tx: typeof dbMock.dbWrite) =>
      tx.user.update({ where: { id: USER_ID }, data: { customerId: null } })
    );

    expect(dbWriteCallsMentioning('customerId')).toEqual(['dbWrite.user.update']);
  });

  it('CONTROL: the scan sees a customerId write via tagged raw SQL', () => {
    // One control per path in WRITE_PATHS. A path named in that list but never demonstrated
    // observable is a claim of coverage the scan may not have — the same failure as the
    // Object.keys version, just narrower.
    void dbMock.dbWrite.$executeRaw(['UPDATE "User" SET "customerId" = NULL'] as never);

    expect(dbWriteCallsMentioning('customerId')).toEqual(['dbWrite.$executeRaw']);
  });
});

describe('deleteUser — the User row survives', () => {
  // Creator Services deals RESTRICT deletes of their buyer and seller: they are the record of
  // Buzz held and paid. If you are about to make account deletion a hard delete, it will fail for
  // every user with a deal, and the retention decision for those records is not yours to make here.
  it('anonymises the row and never deletes it', async () => {
    await deleteUser();

    expect(scrubIndex()).toBeGreaterThanOrEqual(0);
    expect(dbMock.dbWrite.user.delete).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.user.deleteMany).not.toHaveBeenCalled();
    expect(dbWriteCallsMentioning('DELETE FROM "User"')).toEqual([]);
  });

  // The statement itself runs as SQL in creator-service-deal-file-retention.behavior.test.ts.
  const dealUploadsCall = () =>
    dbMock.dbWrite.$executeRaw.mock.calls.findIndex(([sql]) => {
      const { text, values } = sql as unknown as { text: string; values: unknown[] };
      return (
        text?.includes('UPDATE "ServiceDealFile" f SET "removedAt"') && values.includes(USER_ID)
      );
    });

  const withRetentionOn = async (fn: () => Promise<unknown>) => {
    flipt.isFlipt.mockImplementation(
      async (flag?: string) => flag === 'service-deal-file-retention'
    );
    try {
      await fn();
    } finally {
      flipt.isFlipt.mockImplementation(async () => false);
    }
  };

  it("marks the user's own deal uploads removed, in the same transaction", async () => {
    await withRetentionOn(deleteUser);
    const rawCall = dealUploadsCall();
    expect(rawCall).toBeGreaterThanOrEqual(0);
    const [ops] = dbMock.dbWrite.$transaction.mock.calls[0] as [unknown[]];
    expect(ops).toContain(dbMock.dbWrite.$executeRaw.mock.results[rawCall].value);
  });

  it('leaves deal uploads alone while retention is off, or when images are kept for restore', async () => {
    await deleteUser();
    expect(dealUploadsCall()).toBe(-1);
    await withRetentionOn(() =>
      UserService.deleteUser({ id: USER_ID, username: 'gone', removeImages: false } as Parameters<
        typeof UserService.deleteUser
      >[0])
    );
    expect(dealUploadsCall()).toBe(-1);
  });
});

describe('the profile archive before an account deletion', () => {
  const ACTOR = 7;
  const named = () =>
    dbMock.dbWrite.$queryRaw.mockImplementation((async (s: readonly string[]) =>
      s.join('?').includes('"CsamReport"') ? [{ named: true }] : []) as never);
  const deleteAs = (archive: () => Promise<unknown>) =>
    UserService.deleteUser({ id: USER_ID, username: 'gone', actorId: ACTOR, archive });

  beforeEach(() => {
    named();
    dbMock.dbWrite.userProfile.findUnique.mockResolvedValue({ bio: 'pay me offsite' });
    dbMock.dbWrite.userLink.findMany.mockResolvedValue([
      { id: 1, url: 'https://example.invalid/pay', type: 'Sponsorship' },
    ]);
  });

  it('archives the profile and links of a named user before deleting them', async () => {
    const archive = vi.fn(async () => ({}));
    await deleteAs(archive);

    expect(archive).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        actorId: ACTOR,
        clearedFields: [
          'location',
          'bio',
          'message',
          'showcaseSections',
          'folderRows',
          'about',
          'links',
        ],
        profile: { bio: 'pay me offsite' },
      })
    );
    expect(archive.mock.invocationCallOrder[0]).toBeLessThan(
      dbMock.dbWrite.userProfile.deleteMany.mock.invocationCallOrder[0]
    );
  });

  it('archives nothing for a user no report names', async () => {
    dbMock.dbWrite.$queryRaw.mockImplementation((async (s: readonly string[]) =>
      s.join('?').includes('"CsamReport"') ? [{ named: false }] : []) as never);
    const archive = vi.fn(async () => ({}));
    await deleteAs(archive);

    expect(archive).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.userProfile.deleteMany).toHaveBeenCalled();
  });

  it('deletes nothing when the archive fails', async () => {
    await expect(deleteAs(async () => Promise.reject(new Error('s3 down')))).rejects.toThrow(
      's3 down'
    );
    expect(dbMock.dbWrite.userProfile.deleteMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.userLink.deleteMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.user.update).not.toHaveBeenCalled();
  });
});

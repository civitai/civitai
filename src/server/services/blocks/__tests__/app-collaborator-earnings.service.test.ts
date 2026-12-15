import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 🔴 THE PORTFOLIO-LEAK REGRESSION TEST. This is the highest-risk item in the
 * collaborators feature and this suite is its guard.
 *
 * THE FIXTURE IS THE POINT: the owner has TWO apps and the editor is seated on ONE.
 * A one-app fixture cannot distinguish the correct implementation from the leaking one,
 * because with a single app "everything the owner has" and "the shared app" are the
 * same set. Every assertion below therefore names APP_B (the app the editor was never
 * invited to) explicitly.
 *
 * 🔴 WATCHED TO FAIL FIRST. Before the real implementation existed, the same fixture
 * was run against the NAIVE implementation — reusing the pre-existing
 * `appOwnerUserId`-keyed filter with the OWNER's id, which is the obvious way to make
 * an editor see any earnings at all. It returned BOTH apps, and this suite went red
 * with `expected [ 'ab_appA', 'ab_appB' ] not to contain 'ab_appB'`. That is the
 * defect this file exists to keep out.
 */

const { mockDb } = vi.hoisted(() => ({
  mockDb: {
    appBlock: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
    appListing: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
    appCollaborator: {
      findFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
    blockBuzzAttribution: {
      aggregate: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({})),
      groupBy: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
    blockAuthorFeeAccrual: {
      groupBy: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
    /** The author-fee daily history — a raw grouped read. */
    $queryRaw: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    blockGoodPurchase: {
      groupBy: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
  },
}));

vi.mock('~/server/db/client', () => ({ dbRead: mockDb, dbWrite: mockDb }));

const { getAppEarnings, getMyAppRoles } = await import(
  '~/server/services/blocks/app-collaborator-earnings.service'
);

const APP_A = 'ab_appA'; // shared with the editor
const APP_B = 'ab_appB'; // 🔴 the owner's OTHER app — must never surface to the editor
/** The store listings that BACK those blocks — the seat key since the re-key. */
const LISTING_A = 'apl_listingA';
const LISTING_B = 'apl_listingB';
/** 🔴 An OFF-SITE listing the editor is ALSO seated on. It has no block, so no earnings. */
const LISTING_OFF = 'apl_offsite';
/**
 * 🔴 THE TWO SHAPES WHERE THE KIND GATE'S TWO CLAUSES DISAGREE.
 *
 * `getAppEarnings` refuses on `!listingKindSupports(kind,'earnings') || !appBlockId`. On
 * every ordinary row the two clauses agree (onsite⇒block, offsite⇒no block), so a
 * fixture built only from ordinary rows leaves the SECOND clause dead — and the
 * `||`→`&&` mutant SURVIVES the whole suite, which is exactly what a mutation sweep
 * found. These two rows are what make each clause independently load-bearing:
 *
 *   - OFFSITE **with** a block. Not hypothetical: `mapAppBlockToListing` sets
 *     `kind: 'offsite'` while assigning `appBlockId: ab.id` unconditionally whenever the
 *     source AppBlock has an `externalUrl` (reachable via the mod proc
 *     `backfillAppListings`), and `schema.full.prisma` says to discriminate on `kind`,
 *     never on `appBlockId` nullness. Only the KIND clause refuses it — and it is
 *     pointed at APP_B, the lucrative app, so under the mutant the leak is a number.
 *   - ONSITE **without** a block — a listing whose backing AppBlock is missing or not
 *     yet linked. Only the BLOCK clause refuses it.
 */
const LISTING_OFF_WITH_BLOCK = 'apl_offsite_with_block';
const LISTING_ON_NO_BLOCK = 'apl_onsite_no_block';
const OWNER = 100;
const EDITOR = 200;
const STRANGER = 300;

/**
 * The listing table. Each row is what `resolveListingAccess` selects.
 *
 * 🔴 The OFF-SITE row is the new axis: the editor holds a real, accepted seat on it, so
 * every "the editor cannot see earnings here" assertion is about the KIND and not about
 * a missing seat.
 */
const LISTINGS: Record<string, Record<string, unknown>> = {
  [LISTING_A]: {
    id: LISTING_A,
    userId: OWNER,
    kind: 'onsite',
    appBlockId: APP_A,
    revisionOfId: null,
    revisionOf: null,
  },
  [LISTING_B]: {
    id: LISTING_B,
    userId: OWNER,
    kind: 'onsite',
    appBlockId: APP_B,
    revisionOfId: null,
    revisionOf: null,
  },
  [LISTING_OFF]: {
    id: LISTING_OFF,
    userId: OWNER,
    kind: 'offsite',
    appBlockId: null,
    revisionOfId: null,
    revisionOf: null,
  },
  // 🔴 offsite BUT carrying APP_B — the 999,999-cent app. Only the KIND clause refuses.
  [LISTING_OFF_WITH_BLOCK]: {
    id: LISTING_OFF_WITH_BLOCK,
    userId: OWNER,
    kind: 'offsite',
    appBlockId: APP_B,
    revisionOfId: null,
    revisionOf: null,
  },
  // 🔴 onsite BUT with no block. Only the BLOCK clause refuses.
  [LISTING_ON_NO_BLOCK]: {
    id: LISTING_ON_NO_BLOCK,
    userId: OWNER,
    kind: 'onsite',
    appBlockId: null,
    revisionOfId: null,
    revisionOf: null,
  },
};

/** A previous owner of APP_A, before it was transferred to OWNER. */
const PREVIOUS_OWNER = 400;

/**
 * Author-fee accrual rows. Every fee is a distinct power of two, so any total names exactly the
 * rows in it: APP_A's current-owner rows sum to 3 accrued / 12 settled; the previous owner's
 * pre-transfer row (48) and APP_B's row (192) must never be in an APP_A figure.
 */
const FEES = [
  { appBlockId: APP_A, appOwnerUserId: OWNER, status: 'accrued', buzzType: 'yellow', feeBuzz: 1 },
  { appBlockId: APP_A, appOwnerUserId: OWNER, status: 'accrued', buzzType: 'yellow', feeBuzz: 2 },
  { appBlockId: APP_A, appOwnerUserId: OWNER, status: 'settled', buzzType: 'blue', feeBuzz: 4 },
  { appBlockId: APP_A, appOwnerUserId: OWNER, status: 'settled', buzzType: 'yellow', feeBuzz: 8 },
  {
    appBlockId: APP_A,
    appOwnerUserId: PREVIOUS_OWNER,
    status: 'settled',
    buzzType: 'yellow',
    feeBuzz: 48,
  },
  { appBlockId: APP_B, appOwnerUserId: OWNER, status: 'accrued', buzzType: 'yellow', feeBuzz: 192 },
];

/** Goods purchases: APP_A pays its owner 7 of 10; APP_B's 700 must never appear on APP_A. */
const GOODS = [
  { appBlockId: APP_A, appOwnerUserId: OWNER, status: 'paid', price: 10, share: 7 },
  { appBlockId: APP_B, appOwnerUserId: OWNER, status: 'paid', price: 1000, share: 700 },
];

type ScopeWhere = { appBlockId?: string; appOwnerUserId?: number; status?: string };
const inScope = (
  w: ScopeWhere,
  r: { appBlockId: string; appOwnerUserId: number; status?: string }
) =>
  (w.appBlockId === undefined || r.appBlockId === w.appBlockId) &&
  (w.appOwnerUserId === undefined || r.appOwnerUserId === w.appOwnerUserId) &&
  (w.status === undefined || r.status === w.status);

/** Fakes for the two app-scoped reads that HONOUR the where clause they are handed. */
function wireAppScopedReads() {
  mockDb.blockAuthorFeeAccrual.groupBy.mockImplementation(async (args: unknown) => {
    const w = (args as { where: ScopeWhere }).where;
    const acc = new Map<string, { row: (typeof FEES)[number]; sum: number; n: number }>();
    for (const r of FEES.filter((f) => inScope(w, f))) {
      const k = `${r.appBlockId}:${r.status}:${r.buzzType}`;
      const prev = acc.get(k) ?? { row: r, sum: 0, n: 0 };
      acc.set(k, { row: r, sum: prev.sum + r.feeBuzz, n: prev.n + 1 });
    }
    return [...acc.values()].map(({ row, sum, n }) => ({
      appBlockId: row.appBlockId,
      status: row.status,
      buzzType: row.buzzType,
      _sum: { feeBuzz: sum },
      _count: n,
    }));
  });
  // The daily history is raw SQL, so its scope travels as BOUND VALUES, not a where object.
  // This fake reads the scope back out of the query — owner, and the app when the query
  // names `app_block_id` — so a query that dropped either clause returns the wider set.
  mockDb.$queryRaw.mockImplementation(async (query: unknown) => {
    const w = rawScope(query);
    const acc = new Map<string, { status: string; buzzType: string; sum: number; n: number }>();
    for (const r of FEES.filter((f) => inScope(w, f))) {
      const k = `${r.status}:${r.buzzType}`;
      const prev = acc.get(k) ?? { status: r.status, buzzType: r.buzzType, sum: 0, n: 0 };
      acc.set(k, { ...prev, sum: prev.sum + r.feeBuzz, n: prev.n + 1 });
    }
    return [...acc.values()].map((g) => ({
      day: '2026-11-10',
      status: g.status,
      buzzType: g.buzzType,
      count: g.n,
      feeBuzz: g.sum,
    }));
  });
  mockDb.blockGoodPurchase.groupBy.mockImplementation(async (args: unknown) => {
    const w = (args as { where: ScopeWhere }).where;
    const rows = GOODS.filter((g) => inScope(w, g));
    // Grouped by (appBlockId, status), as the read asks for.
    const byApp = new Map<string, typeof rows>();
    for (const r of rows) byApp.set(r.appBlockId, [...(byApp.get(r.appBlockId) ?? []), r]);
    return [...byApp.entries()].map(([appBlockId, appRows]) => ({
      appBlockId,
      status: 'paid',
      _sum: {
        priceBuzz: appRows.reduce((s, r) => s + r.price, 0),
        appOwnerShareBuzz: appRows.reduce((s, r) => s + r.share, 0),
        bluePaidBuzz: 0,
      },
      _count: appRows.length,
    }));
  });
}

/**
 * The scope a raw `Prisma.sql` query binds: the owner is the first value, and the app is the
 * next one only when the text filters on `app_block_id`.
 */
function rawScope(query: unknown): ScopeWhere {
  const q = query as { sql?: string; strings?: string[]; values: unknown[] };
  const text = q.sql ?? (q.strings ?? []).join('?');
  const filtersApp = /"app_block_id"\s*=/.test(text);
  return {
    appOwnerUserId: q.values[0] as number,
    ...(filtersApp ? { appBlockId: q.values[1] as string } : {}),
  };
}

/** Every call either app-scoped read received. */
function appScopedReadCalls() {
  return [
    ...mockDb.blockAuthorFeeAccrual.groupBy.mock.calls,
    ...mockDb.blockGoodPurchase.groupBy.mock.calls,
    ...mockDb.$queryRaw.mock.calls.map(([q]) => [{ where: rawScope(q) }]),
  ] as Array<[{ where: ScopeWhere }]>;
}

/** Owner owns both apps; the editor holds an ACCEPTED seat on APP_A only. */
function wireAccess() {
  mockDb.appBlock.findUnique.mockImplementation(async (args: unknown) => {
    const id = (args as { where: { id: string } }).where.id;
    if (id !== APP_A && id !== APP_B) return null;
    return { id, app: { userId: OWNER } };
  });
  mockDb.appBlock.findMany.mockImplementation(async (args: unknown) => {
    const w = (args as { where: Record<string, unknown> }).where;
    if ((w as { app?: { userId: number } }).app) {
      return (w as { app: { userId: number } }).app.userId === OWNER
        ? [
            { id: APP_A, app: { userId: OWNER } },
            { id: APP_B, app: { userId: OWNER } },
          ]
        : [];
    }
    const ids = (w as { id?: { in: string[] } }).id?.in ?? [];
    return ids.map((id) => ({ id, app: { userId: OWNER } }));
  });
  mockDb.appListing.findUnique.mockImplementation(async (args: unknown) => {
    const id = (args as { where: { id: string } }).where.id;
    return LISTINGS[id] ?? null;
  });
  // The seated-LISTINGS → backing-BLOCKS hop, honouring BOTH filters the service sends:
  // `kind` and `appBlockId: { not: null }`.
  //
  // 🔴 The two are applied INDEPENDENTLY here on purpose. Collapsing them (e.g. treating
  // "offsite" as implying "no block") would make LISTING_OFF_WITH_BLOCK unrepresentable
  // through this fake, and the kind gate would then be certified by a fixture that
  // cannot express the case it exists for.
  mockDb.appListing.findMany.mockImplementation(async (args: unknown) => {
    const w = (args as { where: { id: { in: string[] }; kind?: string; appBlockId?: unknown } })
      .where;
    return Object.values(LISTINGS)
      .filter((l) => w.id.in.includes(l.id as string))
      .filter((l) => (w.kind === undefined ? true : l.kind === w.kind))
      .filter((l) => (w.appBlockId === undefined ? true : l.appBlockId != null))
      .map((l) => ({ appBlockId: l.appBlockId }));
  });
  // 🔴 The editor holds THREE accepted seats: the on-site LISTING_A, the off-site
  // LISTING_OFF, and the off-site-WITH-A-BLOCK LISTING_OFF_WITH_BLOCK. The third is the
  // one that can leak a block id — and therefore money — into a block-keyed query.
  const SEATED = new Set([LISTING_A, LISTING_OFF, LISTING_OFF_WITH_BLOCK]);
  mockDb.appCollaborator.findFirst.mockImplementation(async (args: unknown) => {
    const w = (args as { where: { appListingId: string; userId: number; status?: string } }).where;
    const seated = SEATED.has(w.appListingId);
    return seated && w.userId === EDITOR && w.status === 'accepted' ? { userId: EDITOR } : null;
  });
  mockDb.appCollaborator.findMany.mockImplementation(async (args: unknown) => {
    const w = (args as { where: { userId?: number; status?: string } }).where;
    return w.userId === EDITOR && w.status === 'accepted'
      ? [...SEATED].map((appListingId) => ({ appListingId }))
      : [];
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  wireAccess();
  wireAppScopedReads();
});

describe('getMyAppRoles — 🔴 the editor must never see the owner’s other app', () => {
  it('the OWNER sees both of their apps', async () => {
    const rows = await getMyAppRoles({ userId: OWNER });
    expect(rows.map((r) => r.appBlockId).sort()).toEqual([APP_A, APP_B].sort());
    expect(rows.every((r) => r.role === 'owner')).toBe(true);
  });

  it('🔴 the EDITOR sees ONLY the shared app — APP_B is absent', async () => {
    const rows = await getMyAppRoles({ userId: EDITOR });
    expect(rows).toEqual([{ appBlockId: APP_A, role: 'editor' }]);
    // Stated as its own assertion so the failure message names the leak directly.
    expect(rows.map((r) => r.appBlockId)).not.toContain(APP_B);
  });

  it('a stranger sees nothing', async () => {
    expect(await getMyAppRoles({ userId: STRANGER })).toEqual([]);
  });

  it('runs no attribution aggregate — the lifetime card-purchase share is not read', async () => {
    const rows = await getMyAppRoles({ userId: EDITOR });
    expect(rows.length).toBeGreaterThan(0); // control: the call did resolve an app
    expect(mockDb.blockBuzzAttribution.groupBy).not.toHaveBeenCalled();
    expect(mockDb.blockBuzzAttribution.aggregate).not.toHaveBeenCalled();
    expect(Object.keys(rows[0]).sort()).toEqual(['appBlockId', 'role']);
  });
});

describe('getAppEarnings — per-listing, fail-closed', () => {
  it('the owner reads the app’s author fees and goods sales — this app only', async () => {
    const res = await getAppEarnings({ appListingId: LISTING_A, userId: OWNER });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('unreachable');
    expect(res.role).toBe('owner');
    expect(res.appBlockId).toBe(APP_A);
    expect(res.authorFees.accrued).toEqual({ count: 2, feeBuzz: 3, byBuzzType: { yellow: 3 } });
    expect(res.authorFees.settled).toEqual({
      count: 2,
      feeBuzz: 12,
      byBuzzType: { blue: 4, yellow: 8 },
    });
    expect(res.authorFees.byApp.map((a) => a.appBlockId)).toEqual([APP_A]);
    // The daily history holds this app's four fees and nothing else.
    expect(res.authorFees.daily.reduce((s, d) => s + d.feeBuzz, 0)).toBe(1 + 2 + 4 + 8);
    expect(res.goods.sales).toMatchObject({ count: 1, grossBuzz: 10, shareBuzz: 7 });
  });

  it('the accepted editor reads the SAME whole-app figures as the owner', async () => {
    const owner = await getAppEarnings({ appListingId: LISTING_A, userId: OWNER });
    const editor = await getAppEarnings({ appListingId: LISTING_A, userId: EDITOR });
    if (!owner.ok || !editor.ok) throw new Error('unreachable');
    expect(editor.role).toBe('editor');
    expect(editor.authorFees).toEqual(owner.authorFees);
    expect(editor.goods).toEqual(owner.goods);
  });

  it('🔴 after a transfer, the previous owner’s pre-transfer fees are not shown', async () => {
    // APP_A carries a 48-Buzz fee owed to PREVIOUS_OWNER. It stays theirs (on their own revenue
    // page); the app-scoped figure is the current owner's only.
    const res = await getAppEarnings({ appListingId: LISTING_A, userId: EDITOR });
    if (!res.ok) throw new Error('unreachable');
    expect(res.authorFees.settled.feeBuzz).toBe(12);
    expect(res.authorFees.daily.reduce((s, d) => s + d.feeBuzz, 0)).toBe(1 + 2 + 4 + 8);
  });

  it('returns no card-purchase share fields', async () => {
    const res = await getAppEarnings({ appListingId: LISTING_A, userId: OWNER });
    expect(Object.keys(res).sort()).toEqual([
      'appBlockId',
      'appListingId',
      'authorFees',
      'goods',
      'ok',
      'role',
    ]);
    expect(mockDb.blockBuzzAttribution.aggregate).not.toHaveBeenCalled();
  });

  it('🔴 the editor is REFUSED on the owner’s other listing — and no aggregate is run', async () => {
    const res = await getAppEarnings({ appListingId: LISTING_B, userId: EDITOR });
    expect(res).toEqual({ ok: false, appListingId: LISTING_B, reason: 'notPermitted' });
    // Fail-closed means fail EARLY: refusing after running the query would still have
    // put the owner's numbers in memory on this request.
    expect(appScopedReadCalls()).toEqual([]);
  });

  it('🔴 refusal is `notPermitted`, NOT a zeroed summary', async () => {
    // A zero here would be indistinguishable from "this app earned nothing" — the
    // fabricated-zero trap. The discriminated union makes that unrepresentable.
    const res = await getAppEarnings({ appListingId: LISTING_B, userId: STRANGER });
    expect(res.ok).toBe(false);
    expect(res).not.toHaveProperty('authorFees');
    expect(res).not.toHaveProperty('goods');
    expect(appScopedReadCalls()).toEqual([]);
  });

  it('a missing listing is `notFound`, distinct from `notPermitted`', async () => {
    const res = await getAppEarnings({ appListingId: 'apl_nope', userId: OWNER });
    expect(res).toEqual({ ok: false, appListingId: 'apl_nope', reason: 'notFound' });
  });

  it('🔴 the query carries BOTH scopes (appBlockId AND the current owner)', async () => {
    // A structural assertion on the WHERE clause, because dropping either axis is the
    // leak and a numeric assertion alone would not localise which axis went missing.
    // Called as the EDITOR: the owner axis is the app's current owner, never the caller.
    await getAppEarnings({ appListingId: LISTING_A, userId: EDITOR });
    const calls = appScopedReadCalls();
    // Pending and settled author-fee groupBys, the goods groupBy, and the daily history.
    expect(calls.length).toBe(4);
    for (const [args] of calls) {
      expect(args.where.appBlockId).toBe(APP_A);
      expect(args.where.appOwnerUserId).toBe(OWNER);
    }
  });

  // -------------------------------------------------------------------------
  // 🔴 THE KIND AXIS — earnings are structurally ON-SITE ONLY.
  // -------------------------------------------------------------------------

  describe('🔴 OFF-SITE: the capability is ABSENT, not erroring and not a zero', () => {
    /**
     * `BlockBuzzAttribution` is keyed on `appBlockId`. An off-site listing has no
     * AppBlock, so no attribution row can ever belong to it — the `earnings: false` cell
     * of `CAPABILITIES_BY_KIND`. The refusal has to be an explicit `unsupportedKind`:
     *
     *   - a THROW would read to the client as "something went wrong", and an off-site
     *     developer would file a bug about their broken earnings page; and
     *   - a ZEROED SUMMARY would read as "your app earned nothing", which is worse — it
     *     is a plausible number for a claim the schema cannot support at all.
     */
    it('the OWNER of an off-site listing gets `unsupportedKind`', async () => {
      const res = await getAppEarnings({ appListingId: LISTING_OFF, userId: OWNER });
      expect(res).toEqual({ ok: false, appListingId: LISTING_OFF, reason: 'unsupportedKind' });
    });

    it('🔴 a genuinely SEATED off-site editor gets `unsupportedKind` too — it is the KIND, not the seat', async () => {
      // The fixture seats EDITOR on LISTING_OFF for real, so this cannot be confused
      // with `notPermitted`.
      const res = await getAppEarnings({ appListingId: LISTING_OFF, userId: EDITOR });
      expect(res).toEqual({ ok: false, appListingId: LISTING_OFF, reason: 'unsupportedKind' });
    });

    it('🔴 the two refusals are DISTINGUISHABLE — a stranger still gets `notPermitted`', async () => {
      // Collapsing the two would tell an off-site owner they lack permission on their
      // own listing.
      const stranger = await getAppEarnings({ appListingId: LISTING_OFF, userId: STRANGER });
      expect(stranger).toMatchObject({ reason: 'notPermitted' });
      const owner = await getAppEarnings({ appListingId: LISTING_OFF, userId: OWNER });
      expect(owner).toMatchObject({ reason: 'unsupportedKind' });
    });

    it('NO aggregate is run — there is no id to aggregate on', async () => {
      await getAppEarnings({ appListingId: LISTING_OFF, userId: OWNER });
      expect(appScopedReadCalls()).toEqual([]);
    });

    it('🔴 POSITIVE CONTROL: the SAME owner on the ON-SITE listing does get a summary', async () => {
      // Without this, "no aggregate ran" is indistinguishable from an aggregate mock
      // nothing ever calls.
      const res = await getAppEarnings({ appListingId: LISTING_A, userId: OWNER });
      expect(res.ok).toBe(true);
      expect(appScopedReadCalls().length).toBeGreaterThan(0);
    });

    /**
     * 🔴 THE TWO CLAUSES OF THE KIND GATE, MADE INDEPENDENTLY LOAD-BEARING.
     *
     * The guard is `!listingKindSupports(kind,'earnings') || !appBlockId`. Every fixture
     * above satisfies BOTH clauses at once (offsite AND blockless), so each one alone is
     * sufficient there — and the `||`→`&&` mutant, which only refuses when both fire,
     * behaves identically on every one of them. It survived the full suite for exactly
     * that reason: the second clause was never observed, and the comment claiming it was
     * "asserted TWO ways" described an intention, not a fixture.
     *
     * Each test below satisfies EXACTLY ONE clause, so it is red under `&&` and green
     * under `||` — and neither can be satisfied by the other clause's guard, which is
     * what makes the kill attributable rather than a neighbour's.
     */
    describe('🔴 the `||` is not decorative — one clause fires per case', () => {
      it('CLAUSE 1 ONLY (kind): an OFF-SITE listing that HAS a block is refused', async () => {
        // `appBlockId` is APP_B (truthy), so `!access.appBlockId` is FALSE here — the
        // kind clause is the only thing that can refuse.
        const res = await getAppEarnings({ appListingId: LISTING_OFF_WITH_BLOCK, userId: OWNER });
        expect(res).toEqual({
          ok: false,
          appListingId: LISTING_OFF_WITH_BLOCK,
          reason: 'unsupportedKind',
        });
        // BEHAVIOURAL, not just the label: under `&&` this call reaches the aggregate and
        // returns APP_B's 999,999 cents on a listing whose kind says it cannot earn.
        expect(appScopedReadCalls()).toEqual([]);
      });

      it('CLAUSE 2 ONLY (block): an ON-SITE listing with NO block is refused', async () => {
        // `listingKindSupports('onsite','earnings')` is TRUE here, so the kind clause is
        // FALSE — the block clause is the only thing that can refuse.
        const res = await getAppEarnings({ appListingId: LISTING_ON_NO_BLOCK, userId: OWNER });
        expect(res).toEqual({
          ok: false,
          appListingId: LISTING_ON_NO_BLOCK,
          reason: 'unsupportedKind',
        });
        // Under `&&` this would run four aggregates with `appBlockId: null`.
        expect(appScopedReadCalls()).toEqual([]);
      });

      it('🔴 POSITIVE CONTROL: the fixture rows really do have the disagreeing shapes', async () => {
        // The instrument, not the code: if the LISTINGS table did not actually hold an
        // offsite-with-block and an onsite-without-block row, both tests above would be
        // green for the wrong reason (an ordinary offsite/blockless row refuses under
        // `&&` too).
        const off = (await mockDb.appListing.findUnique({
          where: { id: LISTING_OFF_WITH_BLOCK },
        })) as { kind: string; appBlockId: string | null };
        expect(off.kind).toBe('offsite');
        expect(off.appBlockId).toBe(APP_B);
        const on = (await mockDb.appListing.findUnique({
          where: { id: LISTING_ON_NO_BLOCK },
        })) as { kind: string; appBlockId: string | null };
        expect(on.kind).toBe('onsite');
        expect(on.appBlockId).toBeNull();
      });

      it('a SEATED editor on the offsite-with-block listing is refused too — kind, not seat', async () => {
        const res = await getAppEarnings({ appListingId: LISTING_OFF_WITH_BLOCK, userId: EDITOR });
        expect(res).toMatchObject({ reason: 'unsupportedKind' });
      });
    });
  });

  describe('🔴 getMyAppRoles drops the off-site seat entirely', () => {
    it('the editor’s rows name only the ON-SITE app, though they hold TWO accepted seats', async () => {
      // The off-site seat is real and accepted; it contributes no block id, so it cannot
      // widen a block-keyed read.
      const rows = await getMyAppRoles({ userId: EDITOR });
      expect(rows.map((r) => r.appBlockId)).toEqual([APP_A]);
    });

    it('POSITIVE CONTROL: the fixture really does give the editor THREE accepted seats', async () => {
      const seats = (await mockDb.appCollaborator.findMany({
        where: { userId: EDITOR, status: 'accepted' },
      })) as Array<{ appListingId: string }>;
      expect(seats.map((s) => s.appListingId).sort()).toEqual(
        [LISTING_A, LISTING_OFF, LISTING_OFF_WITH_BLOCK].sort()
      );
    });

    /**
     * 🔴 The shape where "offsite" and "has no block" disagree: `getMyAppRoles` has NO kind
     * gate of its own — it trusts the id set `resolveAccessibleAppBlockIds` hands it — so an
     * off-site listing that carries a block is the one input that could put APP_B in front of
     * a seat-only holder.
     */
    it('🔴 an OFF-SITE seat on a listing that HAS a block yields NO row', async () => {
      const rows = await getMyAppRoles({ userId: EDITOR });
      expect(rows.map((r) => r.appBlockId)).toEqual([APP_A]);
      expect(rows.map((r) => r.appBlockId)).not.toContain(APP_B);
    });
  });
});

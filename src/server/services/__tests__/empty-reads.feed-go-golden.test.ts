import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as FliptClient from '~/server/flipt/client';
import type { Context } from '~/server/createContext';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The feed-go ports of two signed-in reads (apps/feed-go, DESIGN.md §44),
 * `announcement.getFollowedAnnouncements` and `image.getContestCollectionDetails`, answer only their empty
 * case and hand every other request back. They are held to the fixtures in
 * apps/feed-go/testdata/golden/followed-announcements and .../contest-details, which
 * gen-empty-reads.mjs writes from TRANSCRIPTIONS; this test holds them to the REAL code:
 *
 *   - getFollowedAnnouncements runs through the real router (protectedProcedure, isFlagProtected,
 *     the input schema with its default, applyRequestDomainColor) on the fixture's host, with Node's
 *     reads answered as the fixture's state has them (no live announcement by a followed author), with
 *     the live-author short-circuit off and on: the bytes must be the fixture's. feed-go decides that
 *     state with its own statement (followedannouncements.SQL), whose conditions are each one of the
 *     feed query's; so the feed query's `where` is pinned here, literally: a change to it fails this test
 *     and re-opens the question whether feed-go's statement still finds every row it could find;
 *   - getContestCollectionDetails runs through the real router and handler, for an image the viewer may
 *     open and one they may not: the contest statement Node sends must be the fixture's (exact text and
 *     arguments, which feed-go sends too), answered with the fixture's rows, and the bytes the fixture's;
 *   - a fixture marked `handBack` must take the path feed-go hands back: the feed query is run for a
 *     followed live author, and the collections' permissions are read for an image with entries.
 *
 * internal/server/emptyreads_golden_test.go holds the Go routes to the same fixtures. Faked: the process
 * boundaries only (the Prisma clients, the Kysely pools, Flipt) and the clock. The image visibility read,
 * whose answer does not change the empty answer, is answered both ways (the image row, or none); the
 * viewers it is asked for are the image's owner and a moderator (served by the row; neither reaches the
 * block cache) and another viewer (no row: NOT_FOUND).
 */

type Expect = { superjsonBody: string; devalueBody: string };
type Statement = { name: string; sql: string; args: unknown[]; rows: Record<string, unknown>[] };
type Fixture = {
  name: string;
  procedure: string;
  now?: string;
  userId: number;
  serverDomains?: Record<'green' | 'blue' | 'red', { primary: string; aliases: string[] }>;
  host?: string;
  domain?: string;
  input: Record<string, unknown> | null;
  statements: Statement[];
  handBack?: string;
  expect?: Expect;
};

const golden = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden');
const load = (dir: string): Fixture[] =>
  readdirSync(path.join(golden, dir))
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(path.join(golden, dir, f), 'utf8')) as Fixture);
const followed = load('followed-announcements');
const contest = load('contest-details');

const state = vi.hoisted(() => ({
  fliptOn: new Set<string>(),
  visible: true,
  imageOwner: 7201,
  statements: [] as { sql: string; args: unknown[]; rows: unknown[] }[],
  sent: 0,
  failures: [] as string[],
  // Statements the fixture does not hold, recorded instead of failing on the hand-back path.
  allowOthers: false,
  others: [] as { sql: string; values: unknown[] }[],
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async (key: string) => state.fliptOn.has(key)),
  // The executor switches (hot reads) read synchronously: off, so the Prisma path runs.
  isFliptSync: vi.fn(() => false),
  getFliptClientSync: vi.fn(() => ({})),
  ensureFliptInitialized: vi.fn(async () => undefined),
}));

// The image visibility read (assertImageVisibleToViewer, through Kysely on the replica): the image row
// when the fixture's state has it visible, else no row (NOT_FOUND). Every other statement is answered
// by `answer`.
const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);

// One `$queryRaw` tag call: matched to the fixture's statement by its exact text and arguments.
async function answer(strings: readonly string[], ...values: unknown[]) {
  const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
  const st = state.statements.find(
    (s) => s.sql === sql && JSON.stringify(s.args) === JSON.stringify(values)
  );
  if (!st && state.allowOthers) {
    state.others.push({ sql, values });
    return [];
  }
  if (!st) {
    state.failures.push(
      `a statement the fixture does not hold:\n${sql}\n${JSON.stringify(values)}`
    );
    return [];
  }
  state.sent++;
  return st.rows;
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.fliptOn = new Set();
  state.visible = true;
  state.statements = [];
  state.sent = 0;
  state.failures = [];
  state.allowOthers = false;
  state.imageOwner = 7201;
  state.others = [];
  kysely.read
    .mockReset()
    .mockImplementation(async (strings: readonly string[], ...values: unknown[]) => {
      const sql = strings.join('$');
      if (!sql.includes('FROM "Image" i')) return answer(strings, ...values);
      return state.visible
        ? [
            {
              id: values[0],
              userId: state.imageOwner,
              nsfwLevel: 1,
              postId: null,
              ingestion: 'Scanned',
              blockedFor: null,
              visibleSignedOut: null,
            },
          ]
        : [];
    });
  kysely.write.mockReset().mockImplementation(async () => {
    state.failures.push('a statement sent to the primary');
    return [];
  });
  dbMock.dbRead.$queryRaw.mockReset().mockImplementation(answer as never);
  dbMock.dbRead.announcement.findMany.mockReset().mockResolvedValue([] as never);
  dbMock.dbRead.userEngagement.findMany.mockReset().mockResolvedValue([] as never);
});

function stubDomains(f: Fixture) {
  if (!f.serverDomains) return;
  for (const color of ['green', 'blue', 'red'] as const) {
    const d = f.serverDomains[color];
    const up = color.toUpperCase();
    vi.stubEnv(`SERVER_DOMAIN_${up}`, d.primary);
    vi.stubEnv(`SERVER_DOMAIN_${up}_ALIASES`, d.aliases.join(','));
  }
}

// createContext's seed for a signed-in session (src/server/createContext.ts).
const signedInCache = () => ({
  browserTTL: 0,
  edgeTTL: 0,
  staleWhileRevalidate: 0,
  canCache: true,
  skip: false,
});

async function rootFor(f: Fixture, user: Record<string, unknown>) {
  stubDomains(f);
  vi.resetModules();
  const { createCallerFactory } = await import('~/server/trpc');
  const root = {
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    req: { headers: { host: f.host ?? 'other.example' }, query: {} },
    res: { setHeader: () => undefined },
    cache: signedInCache(),
    features: { trpcFlagGuardPerRequest: true, creatorAnnouncements: true, canViewNsfw: true },
  } as unknown as Context;
  return { createCallerFactory, root };
}

async function callFollowed(f: Fixture, input: Record<string, unknown> | undefined) {
  const { createCallerFactory, root } = await rootFor(f, viewer(f.userId));
  const { announcementRouter } = await import('~/server/routers/announcement.router');
  return createCallerFactory(announcementRouter)(root).getFollowedAnnouncements(input as never);
}

async function callContest(f: Fixture, user: Record<string, unknown>) {
  const { createCallerFactory, root } = await rootFor(f, user);
  const { imageRouter } = await import('~/server/routers/image.router');
  return createCallerFactory(imageRouter)(root).getContestCollectionDetails({
    ...f.input,
    authed: true,
  } as never);
}

const viewer = (id: number, isModerator = false) => ({
  id,
  username: 'viewer',
  isModerator,
  tier: 'free',
  bannedAt: null,
});

const bodies = (result: unknown) => ({
  superjsonBody: JSON.stringify({ result: { data: superjson.serialize(result) } }),
  devalueBody: JSON.stringify({ result: { data: devalue.stringify(result) } }),
});

/** followedAnnouncementsWhere for the fixture's viewer, color and instant, written out. */
function expectedFeedWhere(f: Fixture, authorIds?: number[]) {
  const now = new Date(f.now!);
  const v = f.userId;
  return {
    profileOnly: false,
    userId: authorIds ? { in: authorIds } : { not: null },
    user: {
      bannedAt: null,
      announcementMutesReceived: { none: { userId: v } },
      engagingUsers: { none: { targetUserId: v, type: 'Block' } },
      AND: [
        { engagedUsers: { some: { userId: v, type: 'Follow' } } },
        { engagedUsers: { none: { userId: v, type: { in: ['Block', 'Hide'] } } } },
      ],
    },
    ...(f.domain ? { domain: { hasSome: ['all', f.domain] } } : {}),
    AND: [
      {
        disabled: false,
        AND: [
          { OR: [{ startsAt: { lte: now } }, { startsAt: { equals: null } }] },
          { OR: [{ endsAt: { gte: now } }, { endsAt: { equals: null } }] },
        ],
      },
    ],
  };
}

const feedCalls = () =>
  dbMock.dbRead.announcement.findMany.mock.calls
    .map(([args]) => args as { where: unknown; orderBy?: unknown })
    .filter((args) => args.orderBy);

describe('feed-go followed-announcements golden: the real router over each fixture', () => {
  it('finds the fixtures: every host color, and a hand-back', () => {
    expect(followed.filter((f) => !f.handBack).length).toBeGreaterThanOrEqual(5);
    expect(
      followed.filter((f) => f.handBack === 'followed-announcements-present')
    ).not.toHaveLength(0);
    expect(new Set(followed.map((f) => f.domain))).toEqual(new Set(['', 'green', 'blue', 'red']));
  });

  for (const fixture of followed) {
    for (const input of fixture.input
      ? [{ ...fixture.input, authed: true }, fixture.input]
      : [undefined]) {
      it(`${fixture.name}, input ${JSON.stringify(input)}: ${
        fixture.handBack ? 'the hand-back path' : 'bytes, short-circuit off and on'
      }`, async () => {
        vi.setSystemTime(new Date(fixture.now!));
        if (fixture.handBack) {
          // A followed author is live: with the short-circuit on, the narrowing finds them and the
          // feed query runs, narrowed to them; feed-go hands this back.
          state.fliptOn.add('creator-feed-shortcircuit');
          dbMock.dbRead.announcement.findMany.mockImplementation((async (args: {
            orderBy?: unknown;
          }) => (args.orderBy ? [] : [{ userId: 7301 }])) as never);
          dbMock.dbRead.userEngagement.findMany.mockResolvedValue([
            { targetUserId: 7301 },
          ] as never);
          await callFollowed(fixture, input);
          expect(feedCalls().map((c) => c.where)).toEqual([expectedFeedWhere(fixture, [7301])]);
          return;
        }
        // Short-circuit off: the feed query itself finds no row.
        const off = await callFollowed(fixture, input);
        expect(bodies(off)).toEqual(fixture.expect);
        expect(feedCalls().map((c) => c.where)).toEqual([expectedFeedWhere(fixture)]);

        // Short-circuit on: a live author the viewer does not follow, and then no live author at all;
        // either ends the call before the feed query.
        for (const live of [[{ userId: 7301 }], []]) {
          dbMock.dbRead.announcement.findMany.mockReset().mockResolvedValue(live as never);
          state.fliptOn.add('creator-feed-shortcircuit');
          const on = await callFollowed(fixture, input);
          expect(bodies(on)).toEqual(fixture.expect);
          expect(feedCalls()).toEqual([]);
        }
      });
    }
  }
});

describe('feed-go contest-details golden: the real router over each fixture', () => {
  it('finds the fixtures: served ids and a hand-back', () => {
    expect(contest.filter((f) => !f.handBack).length).toBeGreaterThanOrEqual(3);
    expect(contest.filter((f) => f.handBack === 'contest-details-present')).not.toHaveLength(0);
  });

  for (const fixture of contest) {
    it(`${fixture.name}: ${
      fixture.handBack ? 'the hand-back path' : 'statement and bytes, visible or not'
    }`, async () => {
      state.statements = fixture.statements;
      // The viewer owns the image: the visibility read finds it, and no block check runs.
      state.imageOwner = fixture.userId;
      if (fixture.handBack) {
        // Node goes on to read the entries' collections' permissions for the viewer: the case feed-go
        // hands back.
        state.allowOthers = true;
        await callContest(fixture, viewer(fixture.userId + 100, true));
        expect(state.failures).toEqual([]);
        expect(state.sent).toBe(1);
        const collections = [
          ...new Set(fixture.statements[0].rows.map((r) => (r.collection as { id: number }).id)),
        ];
        expect(
          state.others.some((o) =>
            collections.every((id) => JSON.stringify(o.values).includes(`${id}`))
          )
        ).toBe(true);
        return;
      }
      // Each call builds its modules afresh (rootFor), so the per-pod LRU starts empty every time.
      for (const [user, visible] of [
        [viewer(fixture.userId), true],
        [viewer(fixture.userId + 100, true), true],
        [viewer(fixture.userId + 200), false],
      ] as const) {
        state.visible = visible;
        state.sent = 0;
        expect(bodies(await callContest(fixture, user))).toEqual(fixture.expect);
        expect(state.sent).toBe(visible ? 1 : 0);
      }
      expect(state.failures).toEqual([]);
      expect(state.others).toEqual([]);
    });
  }
});

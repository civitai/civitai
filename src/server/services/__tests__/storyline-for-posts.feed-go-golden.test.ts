import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Prisma } from '@prisma/client';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as FliptClient from '~/server/flipt/client';
import type { Context } from '~/server/createContext';
import { getStorylinesForPostsSchema } from '~/server/schema/storyline.schema';
import {
  clampRequestBrowsingLevels,
  type RequestBrowsingLevels,
  requestDomainBrowsingLevelCap,
  stripBlockedForNonModerator,
} from '~/server/utils/browsing-level';
import { storylineReaderLevel } from '~/server/utils/storyline-reader-level';

/**
 * The feed-go port of `storyline.getForPosts` (apps/feed-go, DESIGN.md §28) is held to the fixtures in
 * apps/feed-go/testdata/golden/storyline-posts: the level the service is called with, the statements it
 * sends with `kysely-hot-reads-8` on (the four Kysely chapter reads, then the participation statement),
 * and the answer it gives for the rows each fixture's replica holds. Those fixtures are written by
 * gen-storyline-posts.mjs from TRANSCRIPTIONS of this code; this test runs the real code over the same
 * rows, so a transcription that drifts fails here, and feed-go's own golden test
 * (internal/server/storylineposts_golden_test.go) holds the port to the same fixtures.
 *
 * Real: the router's level (applyDomainFeature's two steps, the schema, storylineReaderLevel) for the
 * fixture's session and host features, getStorylinesForPosts, its Kysely chapter read, its excluded-users
 * read (the hidden-preferences hash) and its participation statement. Faked: the process boundaries only.
 * The replica (each statement answered from the fixture's rows after its text and arguments are
 * checked), the cache cluster (the shared mock: the hash fields are the fixture's lists), and the Flipt
 * client (`kysely-hot-reads-8` on). The clock is the fixture's instant.
 */

type Statement = { name: string; sql: string; args: unknown[]; rows: Record<string, unknown>[] };
type Fixture = {
  name: string;
  now: string;
  request: {
    host: string;
    input: string;
    viewer: { id: number; browsingLevel: number; showNsfw: boolean };
  };
  features: { canViewNsfw: boolean; isGreen: boolean };
  redis: {
    hiddenPrefs: {
      key: string;
      lists: { hidden: number[]; blockedBy: number[]; blocked: number[] };
    };
  };
  expect: { level: number; statements: Statement[]; superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/storyline-posts');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

const KYSELY_FLAG = 'kysely-hot-reads-8';

const state = vi.hoisted(() => ({
  fixture: null as unknown as Fixture,
  used: {} as Record<string, number>,
  failures: [] as string[],
  flags: [] as string[],
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async (flag: string) => {
    state.flags.push(flag);
    return flag === KYSELY_FLAG;
  }),
}));

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);

const { getStorylinesForPosts } = await import('~/server/services/storyline.service');

const HIDDEN_FIELDS: Record<string, 'hidden' | 'blockedBy' | 'blocked'> = {
  'hidden-users-5': 'hidden',
  'blocked-by-users-2': 'blockedBy',
  'blocked-users-2': 'blocked',
};

/** The timestamp columns, as the pools hand them back: Dates. */
const DATE_COLUMNS = new Set([
  'removedAt',
  'ownerBannedAt',
  'ownerDeletedAt',
  'publishedAt',
  'authorBannedAt',
  'authorDeletedAt',
]);
const asPoolRow = (row: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => [
      k,
      DATE_COLUMNS.has(k) && typeof v === 'string' ? new Date(v) : v,
    ])
  );

/** Answers a statement from the fixture, after checking its text (exactly) and arguments. */
const answer = (sql: string, values: unknown[]) => {
  const st = state.fixture.expect.statements.find((s) => s.sql === sql);
  if (!st) {
    state.failures.push(`a statement the fixture does not hold:\n${sql}`);
    return [];
  }
  state.used[st.name] = (state.used[st.name] ?? 0) + 1;
  if (JSON.stringify(values) !== JSON.stringify(st.args))
    state.failures.push(
      `${st.name} args ${JSON.stringify(values)}, fixture ${JSON.stringify(st.args)}`
    );
  return st.rows.map(asPoolRow);
};

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.used = {};
  state.failures = [];
  state.flags = [];
  // The viewer's hidden and blocked users, one field each of their hidden-preferences hash.
  redisMock.redis.packed.hGet.mockImplementation(async (hashKey: string, field: string) => {
    const prefs = state.fixture.redis.hiddenPrefs;
    const list = HIDDEN_FIELDS[field];
    if (!list || hashKey !== prefs.key) return null;
    return prefs.lists[list].map((id) => ({ id, username: `user${id}` }));
  });
  kysely.read
    .mockReset()
    .mockImplementation(async (strings: readonly string[], ...values: unknown[]) =>
      answer(
        strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, ''),
        values
      )
    );
  dbMock.dbRead.$queryRaw.mockReset().mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const q = Prisma.sql(strings, ...(values as never[]));
    return answer(q.text, q.values);
  }) as never);
});

describe('feed-go storyline-posts golden: the service over each fixture', () => {
  it('finds the fixtures, with every statement between them', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(8);
    const names = new Set(fixtures.flatMap((f) => f.expect.statements.map((s) => s.name)));
    expect([...names].sort()).toEqual([
      'chapters',
      'participating',
      'posts',
      'roots',
      'storylines',
    ]);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's level, statements and answer`, async () => {
      state.fixture = fixture;
      vi.setSystemTime(new Date(fixture.now));
      const { viewer } = fixture.request;
      const ctx = {
        user: {
          id: viewer.id,
          isModerator: false,
          browsingLevel: viewer.browsingLevel,
          showNsfw: viewer.showNsfw,
        },
        features: fixture.features,
        req: { headers: { host: fixture.request.host } },
      } as unknown as Pick<Context, 'user' | 'features' | 'req'>;
      // applyDomainFeature on the raw input, then the schema, then storylineReaderLevel.
      const raw = JSON.parse(fixture.request.input).json as RequestBrowsingLevels & {
        postIds: number[];
      };
      stripBlockedForNonModerator(raw, false);
      const cap = requestDomainBrowsingLevelCap(ctx);
      if (cap !== undefined) clampRequestBrowsingLevels(raw, cap);
      const input = getStorylinesForPostsSchema.parse(raw);
      const browsingLevel = storylineReaderLevel(ctx, input.browsingLevel);
      expect(browsingLevel).toBe(fixture.expect.level);

      const result = await getStorylinesForPosts({
        postIds: input.postIds,
        viewer: ctx.user as never,
        browsingLevel,
      });
      expect(state.failures).toEqual([]);
      expect(state.used).toEqual(
        Object.fromEntries(fixture.expect.statements.map((s) => [s.name, 1]))
      );
      // The chapters were read the Kysely way because the flag said so (none read for no ids).
      expect(state.flags.includes(KYSELY_FLAG)).toBe(input.postIds.length > 0);
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }
});

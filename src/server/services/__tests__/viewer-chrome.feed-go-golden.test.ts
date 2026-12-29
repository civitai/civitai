import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { dbMock } from '~/__tests__/mocks/db.mock';
import type { Context } from '~/server/createContext';
import { buildTrpcCacheHeaders } from '~/server/trpc/edge-cache-headers';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The feed-go ports of the two signed-in page-chrome reads (apps/feed-go, DESIGN.md §41),
 * `chat.getUnreadCount` and `announcement.getDismissedAnnouncements`, are held to the fixtures in
 * apps/feed-go/testdata/golden/viewer-chrome. gen-viewer-chrome.mjs writes them from TRANSCRIPTIONS
 * (the statements' text, the domain walk, the handlers' assembly); this test holds them to the REAL
 * code, not a copy:
 *
 *   - the real routers run through their whole middleware chain (publicProcedure, protectedProcedure,
 *     the input schema and applyRequestDomainColor) for the fixture's signed-in viewer and Host, with
 *     the SERVER_DOMAIN_* configuration set as the app reads it (serverDomainMap is built from the
 *     environment at import, so every fixture imports afresh);
 *   - every statement they send (Prisma.sql's `.text` and `.values` for the chat badge, the compiled
 *     Kysely statement and its parameters for the dismissals) must be the fixture's, in the fixture's
 *     order, and each is answered with the fixture's rows;
 *   - the answer must be the fixture's superjson and devalue bytes, and the procedure's own cache
 *     header nothing (no edgeCacheIt: the app's private default applies, as feed-go sends).
 *
 * It also pins what feed-go hands back instead of answering: a signed-out, deleted or banned viewer is
 * refused (401 / 401 / 403), and a `domain` outside the enum is a 400. feed-go's own golden test
 * (internal/server/viewerchrome_golden_test.go) holds the Go routes to the same fixtures. Faked: the
 * process boundary only (the replica under dbRead and kyselyRead) and the clock.
 */

type Statement = { name: string; sql: string; args: unknown[]; rows: Record<string, unknown>[] };
type Fixture = {
  name: string;
  procedure: 'chat.getUnreadCount' | 'announcement.getDismissedAnnouncements';
  now: string;
  userId: number;
  serverDomains?: Record<'green' | 'blue' | 'red', { primary: string; aliases: string[] }>;
  host?: string;
  domain?: string;
  statements: Statement[];
  expect: { superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/viewer-chrome');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Fixture);

const state = vi.hoisted(() => ({
  fixture: null as unknown as {
    statements: { name: string; sql: string; args: unknown[]; rows: unknown[] }[];
  },
  sent: [] as string[],
  failures: [] as string[],
}));

// One statement the replica is sent: matched to the fixture's by its exact text, its arguments checked.
function answer(sql: string, args: unknown[]) {
  const st = state.fixture.statements.find((s) => s.sql === sql);
  if (!st) {
    state.failures.push(`a statement the fixture does not hold:\n${sql}`);
    return [];
  }
  state.sent.push(st.name);
  if (JSON.stringify(args) !== JSON.stringify(st.args))
    state.failures.push(
      `${st.name} args ${JSON.stringify(args)}, fixture ${JSON.stringify(st.args)}`
    );
  return st.rows;
}

// kyselyRead is the real Kysely client over a connection that answers from the fixture.
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { pgliteKysely } = await import('~/__tests__/pglite-kysely');
  const fake = {
    query: async (sql: string, params: unknown[]) => ({
      rows: answer(sql, JSON.parse(JSON.stringify(params))),
      affectedRows: 0,
    }),
  };
  const kyselyRead = pgliteKysely(() => fake as never);
  return { loadKyselyDb: async () => ({ kyselyRead }) };
});

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  state.sent = [];
  state.failures = [];
  // dbRead.$queryRaw receives the Prisma.sql object the handler built.
  dbMock.dbRead.$queryRaw
    .mockReset()
    .mockImplementation((async (q: { text: string; values: unknown[] }) =>
      answer(q.text, q.values)) as never);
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

async function callerFor(f: Fixture, user: Record<string, unknown> | undefined) {
  stubDomains(f);
  vi.resetModules();
  const { createCallerFactory } = await import('~/server/trpc');
  const root = {
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    req: { headers: { host: f.host ?? 'other.example' }, query: {} },
    cache: signedInCache(),
    features: { canViewNsfw: true },
  };
  if (f.procedure === 'chat.getUnreadCount') {
    const { chatRouter } = await import('~/server/routers/chat.router');
    const caller = createCallerFactory(chatRouter)(root as unknown as Context);
    return { root, call: (input?: unknown) => caller.getUnreadCount(input as never) };
  }
  const { announcementRouter } = await import('~/server/routers/announcement.router');
  const caller = createCallerFactory(announcementRouter)(root as unknown as Context);
  return { root, call: (input?: unknown) => caller.getDismissedAnnouncements(input as never) };
}

const viewer = (f: Fixture) => ({ id: f.userId, username: 'viewer' });

describe('feed-go viewer-chrome golden: the real routers over each fixture', () => {
  it('finds both procedures, with rows in every statement', () => {
    const per = (p: string) => fixtures.filter((f) => f.procedure === p).length;
    expect(per('chat.getUnreadCount')).toBeGreaterThanOrEqual(4);
    expect(per('announcement.getDismissedAnnouncements')).toBeGreaterThanOrEqual(5);
    const rows = (name: string) =>
      fixtures.flatMap((f) => f.statements.filter((s) => s.name === name)).flatMap((s) => s.rows)
        .length;
    expect(rows('inbox')).toBeGreaterThanOrEqual(3);
    expect(rows('requests')).toBeGreaterThanOrEqual(3);
    expect(rows('dismissed')).toBeGreaterThanOrEqual(6);
    // No color, the walk's two cases that differ from the board color, and the plain ones.
    expect(
      new Set(
        fixtures
          .filter((f) => f.procedure === 'announcement.getDismissedAnnouncements')
          .map((f) => f.domain)
      )
    ).toEqual(new Set(['', 'green', 'blue', 'red']));
  });

  for (const fixture of fixtures) {
    for (const input of [{ authed: true }, undefined]) {
      it(`${fixture.name}, input ${JSON.stringify(input)}: statements, bytes, header`, async () => {
        state.fixture = fixture;
        vi.setSystemTime(new Date(fixture.now));
        if (fixture.host) {
          stubDomains(fixture);
          vi.resetModules();
          const { getRequestDomainColor } = await import('~/server/utils/server-domain');
          expect(getRequestDomainColor({ headers: { host: fixture.host } }) ?? '').toBe(
            fixture.domain
          );
        }
        const { root, call } = await callerFor(fixture, viewer(fixture));
        const result = await call(input);

        expect(state.failures).toEqual([]);
        expect(state.sent).toEqual(fixture.statements.map((s) => s.name));
        expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
          fixture.expect.superjsonBody
        );
        expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
          fixture.expect.devalueBody
        );
        const { headers } = buildTrpcCacheHeaders({
          cache: root.cache,
          type: 'query',
          errorCount: 0,
          paths: [fixture.procedure],
        });
        expect(headers['Cache-Control']).toBeUndefined();
      });
    }
  }

  // What feed-go hands back rather than answering, pinned on Node's side.
  for (const procedure of ['chat.getUnreadCount', 'announcement.getDismissedAnnouncements']) {
    const fixture = fixtures.find((f) => f.procedure === procedure)!;
    it(`${procedure}: signed out, deleted and banned viewers are refused before any statement`, async () => {
      state.fixture = fixture;
      vi.setSystemTime(new Date(fixture.now));
      for (const [user, code] of [
        [undefined, 'UNAUTHORIZED'],
        [{ ...viewer(fixture), deletedAt: new Date('2026-12-01T00:00:00.000Z') }, 'UNAUTHORIZED'],
        [{ ...viewer(fixture), bannedAt: new Date('2026-12-01T00:00:00.000Z') }, 'FORBIDDEN'],
      ] as const) {
        const { call } = await callerFor(fixture, user as Record<string, unknown> | undefined);
        await expect(call({ authed: true })).rejects.toMatchObject({ code });
      }
      expect(state.sent).toEqual([]);
    });
  }

  it('announcement.getDismissedAnnouncements: a domain outside the enum is a 400; a valid one and an unknown key are read past', async () => {
    const fixture = fixtures.find((f) => f.name === 'dismissed-red')!;
    state.fixture = fixture;
    vi.setSystemTime(new Date(fixture.now));
    const { call } = await callerFor(fixture, viewer(fixture));
    await expect(call({ domain: 'purple' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(call({ domain: 1 })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(call({ domain: null })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(state.sent).toEqual([]);
    for (const input of [{ domain: 'green' }, { limit: 5 }]) {
      state.sent = [];
      const result = await call(input);
      expect(state.failures).toEqual([]);
      // The Host's color, never the input's.
      expect(state.sent).toEqual(['dismissed']);
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
    }
  });
});

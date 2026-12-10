import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../../../lib/server/__tests__/abuse-detection-pglite.harness';

/**
 * The Bulk Ban email-domain census, against a real Postgres carrying the real index migration: the
 * paging, the filters and the normalization are SQL, and the audit row is the reason the search is an
 * action at all. Driven through the route action so the grant check and the fail-closed audit are
 * what is tested, not a service called around them.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle, setBanned } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  setBanned: vi.fn(),
}));

vi.mock('$lib/server/db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
vi.mock('$app/server', () => ({ getRequestEvent: () => ({ locals: {} }) }));
vi.mock('$lib/server/user-actions.service', async (orig) => ({
  ...(await orig<object>()),
  setBanned,
  banConfirmed: vi.fn(async () => true),
}));

const { actions } = await import('../+page.server');

const MIGRATION = fileURLToPath(
  new URL(
    '../../../../../../../packages/civitai-db-schema/prisma/migrations/20280115120000_user_email_domain_lookup_indexes/migration.sql',
    import.meta.url
  )
);

const SCHEMA = `
CREATE DOMAIN citext AS text;
CREATE TABLE "User" (
  id INTEGER PRIMARY KEY,
  username citext UNIQUE,
  email citext UNIQUE,
  "bannedAt" TIMESTAMP(3),
  "deletedAt" TIMESTAMP(3)
);
CREATE TABLE "ModActivity" (
  id SERIAL PRIMARY KEY,
  "userId" INTEGER,
  activity TEXT NOT NULL,
  "entityType" TEXT,
  "entityId" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  host TEXT,
  credential TEXT,
  "reviewBatchId" TEXT,
  "reviewTier" TEXT,
  "declaredSuspect" BOOLEAN,
  details JSONB
);`;

const DOMAIN = 'example.invalid';
const OTHER = 'other.invalid';
const ADMIN = { id: 900, username: 'mod-a', roles: ['moderator:admin'] };
const NO_GRANT = { id: 901, username: 'mod-b', roles: [] as string[] };

let pg: PGlite;
const statements: string[] = [];
const params: (unknown[] | undefined)[] = [];
let rawQuery: PGlite['query'];
let failNextUserRead: unknown = null;

type Result = { type?: string; status?: number; data?: Record<string, unknown> } & Record<
  string,
  unknown
>;

const post = async (
  action: 'domainAccounts' | 'banAll',
  fields: Record<string, string>,
  user: { id: number; username: string; roles: string[] } = ADMIN,
  grants: Record<string, boolean> = {}
): Promise<Result> => {
  const run = (actions as Record<string, (e: unknown) => Promise<unknown>>)[action];
  const out = (await run({
    request: new Request('https://moderator.example/retool/bulk-ban', {
      method: 'POST',
      body: new URLSearchParams(fields),
    }),
    locals: { user, grants },
  })) as Result;
  return out;
};

/** The action's payload, success or `fail(...)` alike. */
const payload = (r: Result) => (r.data ?? r) as Record<string, unknown>;

type Page = {
  accounts: { id: number; username: string; bannedAt: Date | null; deletedAt: Date | null }[];
  nextCursor: number | null;
  total: number | null;
  totalCapped: boolean;
};
const page = (r: Result) => payload(r).domainPage as Page;

const insertUser = (
  id: number,
  email: string,
  opts: { username?: string; banned?: boolean; deleted?: boolean } = {}
) =>
  pg.query(
    `INSERT INTO "User" (id, username, email, "bannedAt", "deletedAt") VALUES ($1, $2, $3, $4, $5)`,
    [
      id,
      opts.username ?? `user${id}`,
      email,
      opts.banned ? new Date() : null,
      opts.deleted ? new Date() : null,
    ]
  );

const auditRows = async () =>
  (
    await pg.query<{
      userId: number;
      entityType: string;
      entityId: number | null;
      details: Record<string, unknown>;
    }>(
      `SELECT "userId", "entityType", "entityId", details FROM "ModActivity" WHERE activity = 'emailDomainLookup' ORDER BY id`
    )
  ).rows;

beforeAll(async () => {
  pg = await freshPglite();
  await pg.exec(SCHEMA);
  // The migration itself, so an expression Postgres will not index, or one the query no longer
  // matches, fails here rather than on the replica. CONCURRENTLY needs a separate session PGlite has
  // no use for; the indexes are otherwise the shipped statements.
  const sqlText = readFileSync(MIGRATION, 'utf8')
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .replace(/CONCURRENTLY /g, '');
  await pg.exec(sqlText);

  const query = pg.query.bind(pg);
  rawQuery = query;
  (pg as { query: typeof pg.query }).query = (async (text: string, values?: unknown[]) => {
    statements.push(text);
    params.push(values);
    if (failNextUserRead && text.includes('FROM "User"')) {
      const e = failNextUserRead;
      failNextUserRead = null;
      throw e;
    }
    return query(text, values);
  }) as typeof pg.query;
  dbHandle.current = new Kysely({ dialect: pgliteDialect(pg) });
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  await pg.exec(`TRUNCATE "User", "ModActivity" RESTART IDENTITY`);
  statements.length = 0;
  params.length = 0;
  failNextUserRead = null;
  setBanned.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('paging the census', () => {
  it('walks every account on the domain exactly once, newest first, and holds still under new signups', async () => {
    // 25 on the domain, ids interleaved with another domain's so a missing domain filter shows.
    for (let i = 1; i <= 50; i++) await insertUser(i, `a${i}@${i % 2 ? DOMAIN : OTHER}`);
    // One page is 100 rows; pad the domain past two pages so paging is exercised at the real size.
    for (let i = 1001; i <= 1200; i++) await insertUser(i, `b${i}@${DOMAIN}`);

    const seen: number[] = [];
    let first = await post('domainAccounts', { domains: DOMAIN });
    expect(page(first).total).toBe(225);
    seen.push(...page(first).accounts.map((a) => a.id));

    // A signup between pages must not shift page 2: keyset, not OFFSET.
    await insertUser(5000, `late@${DOMAIN}`);

    let cursor = page(first).nextCursor;
    while (cursor) {
      const next = await post('domainAccounts', { domains: DOMAIN, before: String(cursor) });
      seen.push(...page(next).accounts.map((a) => a.id));
      expect(page(next).total).toBeNull();
      cursor = page(next).nextCursor;
      first = next;
    }

    const expected = [
      ...Array.from({ length: 200 }, (_, i) => 1200 - i),
      ...Array.from({ length: 25 }, (_, i) => 49 - 2 * i),
    ];
    expect(seen).toEqual(expected);
    expect(seen).not.toContain(5000);
  });
});

describe('several domains', () => {
  it('pages the merge of every domain once each, newest first, across page boundaries', async () => {
    const third = 'third.invalid';
    // Ids interleaved across three domains, unevenly (70/20/10), so one domain fills most of a page:
    // a per-branch limit cut to a share of the page, or a merge that drops or repeats rows at the
    // cursor, shows. 250 rows is two and a half pages.
    await pg.query(
      `INSERT INTO "User" (id, username, email)
       SELECT g, 'u' || g, 'u' || g || '@' ||
         CASE WHEN g % 10 < 7 THEN $1 WHEN g % 10 < 9 THEN $2 ELSE $3 END
       FROM generate_series(1, 250) g`,
      [DOMAIN, OTHER, third]
    );
    await insertUser(9999, `x@unsearched.invalid`);

    const seen: number[] = [];
    const first = page(await post('domainAccounts', { domains: `${DOMAIN}, ${OTHER} ${third}` }));
    expect(first.total).toBe(250);
    seen.push(...first.accounts.map((a) => a.id));
    let cursor = first.nextCursor;
    while (cursor) {
      const next = page(
        await post('domainAccounts', {
          domains: `${DOMAIN}, ${OTHER} ${third}`,
          before: String(cursor),
        })
      );
      seen.push(...next.accounts.map((a) => a.id));
      cursor = next.nextCursor;
    }
    expect(seen).toEqual(Array.from({ length: 250 }, (_, i) => 250 - i));
  });

  it('refuses more than 5 domains without querying', async () => {
    const six = Array.from({ length: 6 }, (_, i) => `d${i}.invalid`).join(' ');
    const r = await post('domainAccounts', { domains: six });
    expect(r.status).toBe(400);
    expect(String(payload(r).domainError)).toMatch(/at most 5 domains/);
    expect(statements.some((s) => s.includes('FROM "User"'))).toBe(false);
  });
});

describe('the banned filter', () => {
  it('lists banned and deleted accounts marked, and drops them when hidden, with the count to match', async () => {
    await insertUser(1, `live@${DOMAIN}`);
    await insertUser(2, `gone@${DOMAIN}`, { banned: true });
    await insertUser(3, `left@${DOMAIN}`, { deleted: true });

    const census = page(await post('domainAccounts', { domains: DOMAIN }));
    expect(census.accounts.map((a) => a.id)).toEqual([3, 2, 1]);
    expect(census.accounts[1].bannedAt).not.toBeNull();
    expect(census.total).toBe(3);

    const active = page(await post('domainAccounts', { domains: DOMAIN, hideBanned: 'true' }));
    expect(active.accounts.map((a) => a.id)).toEqual([1]);
    expect(active.total).toBe(1);
  });

  it('"Select all matching" returns only accounts a ban can act on', async () => {
    await insertUser(1, `live@${DOMAIN}`);
    await insertUser(2, `gone@${DOMAIN}`, { banned: true });

    const r = await post('domainAccounts', { domains: DOMAIN, mode: 'all' });
    expect(payload(r).domainIds).toEqual({ ids: [1], more: false });
  });

  it('"Select all matching" stops at 1000, newest first, and says more match', async () => {
    await pg.query(
      `INSERT INTO "User" (id, username, email)
       SELECT g, 'u' || g, 'u' || g || '@' || $1 FROM generate_series(1, 1001) g`,
      [DOMAIN]
    );

    const r = await post('domainAccounts', { domains: DOMAIN, mode: 'all' });
    const { ids, more } = payload(r).domainIds as { ids: number[]; more: boolean };
    expect(more).toBe(true);
    expect(ids).toEqual(Array.from({ length: 1000 }, (_, i) => 1001 - i));
  });
});

describe('the local-part match', () => {
  it('ignores dots, dashes, underscores, case and any +tag, on the searched domain only', async () => {
    await insertUser(1, `john.doe@${DOMAIN}`);
    await insertUser(2, `John_Doe@${DOMAIN}`);
    await insertUser(3, `jo-hn.doe+promo@${DOMAIN}`);
    await insertUser(4, `johndoe7@${DOMAIN}`);
    await insertUser(5, `jane.doe@${DOMAIN}`);
    await insertUser(6, `john.doe@${OTHER}`);
    await insertUser(7, `jo+hndoe@${DOMAIN}`);

    const r = page(
      await post('domainAccounts', { domains: DOMAIN, localPart: 'J.O_H-N.Doe+anything' })
    );
    expect(r.accounts.map((a) => a.id).sort()).toEqual([1, 2, 3, 4]);
  });

  it('matches LIKE wildcards literally', async () => {
    await insertUser(1, `abcx@${DOMAIN}`);
    await insertUser(2, `abc%x@${DOMAIN}`);

    const r = page(await post('domainAccounts', { domains: DOMAIN, localPart: 'abc%' }));
    expect(r.accounts.map((a) => a.id)).toEqual([2]);
  });

  it('refuses a local part under 3 characters once normalized, without querying', async () => {
    const r = await post('domainAccounts', { domains: DOMAIN, localPart: 'a.b+cdef' });
    expect(r.status).toBe(400);
    expect(String(payload(r).domainError)).toMatch(/at least 3 characters/);
    expect(statements.some((s) => s.includes('FROM "User"'))).toBe(false);
    expect(await auditRows()).toEqual([]);
  });
});

describe('the username prefix', () => {
  it('matches the start of the username, case-insensitively, on the domain', async () => {
    await insertUser(1, `a@${DOMAIN}`, { username: 'abcfirst' });
    await insertUser(2, `b@${DOMAIN}`, { username: 'ABCsecond' });
    await insertUser(3, `c@${DOMAIN}`, { username: 'xabc' });
    await insertUser(4, `d@${OTHER}`, { username: 'abcother' });

    const r = page(await post('domainAccounts', { domains: DOMAIN, usernamePrefix: 'abc' }));
    expect(r.accounts.map((a) => a.id)).toEqual([2, 1]);
  });

  it('refuses a prefix under 3 characters', async () => {
    const r = await post('domainAccounts', { domains: DOMAIN, usernamePrefix: 'ab' });
    expect(r.status).toBe(400);
  });
});

describe('who may search', () => {
  it('refuses a moderator without the Bulk Ban grant before any query or audit row', async () => {
    await insertUser(1, `live@${DOMAIN}`);

    const r = await post('domainAccounts', { domains: DOMAIN }, NO_GRANT);

    expect(r.status).toBe(403);
    expect(payload(r).domainPage).toBeUndefined();
    expect(statements.some((s) => s.includes('FROM "User"'))).toBe(false);
    expect(await auditRows()).toEqual([]);

    // Positive control: the same call with the grant returns the account.
    expect(page(await post('domainAccounts', { domains: DOMAIN })).accounts).toHaveLength(1);
  });
});

describe('the audit row', () => {
  it('records who searched which domain, with what, and the result count, once per page', async () => {
    for (let i = 1; i <= 101; i++) await insertUser(i, `u${i}@${DOMAIN}`);

    const first = page(await post('domainAccounts', { domains: `@${DOMAIN.toUpperCase()}` }));
    await post('domainAccounts', { domains: DOMAIN, before: String(first.nextCursor) });

    const rows = await auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      userId: ADMIN.id,
      entityType: 'emailDomain',
      entityId: null,
      details: {
        domains: [DOMAIN],
        localPart: null,
        usernamePrefix: null,
        includeBanned: true,
        before: null,
        mode: 'page',
        resultCount: 101,
      },
    });
    expect(rows[1].details).toMatchObject({ before: first.nextCursor, resultCount: 1 });
  });

  it('shows nothing when the row cannot be written', async () => {
    await insertUser(1, `live@${DOMAIN}`);
    await pg.exec(`ALTER TABLE "ModActivity" RENAME TO "ModActivityGone"`);
    try {
      const r = await post('domainAccounts', { domains: DOMAIN });
      expect(r.status).toBe(503);
      expect(payload(r).domainPage).toBeUndefined();
      expect(JSON.stringify(payload(r))).not.toContain(`live@${DOMAIN}`);
    } finally {
      await pg.exec(`ALTER TABLE "ModActivityGone" RENAME TO "ModActivity"`);
    }
  });
});

describe('failure', () => {
  it('turns a statement timeout into "narrow the search", never rows', async () => {
    await insertUser(1, `live@${DOMAIN}`);
    failNextUserRead = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });

    const r = await post('domainAccounts', { domains: DOMAIN });

    expect(r.status).toBe(400);
    expect(String(payload(r).domainError)).toMatch(/Narrow it/);
    expect(payload(r).domainPage).toBeUndefined();
    expect((await auditRows())[0].details).toMatchObject({ timedOut: true, resultCount: 0 });
  });

  it('runs the lookup under the statement timeout, in its own transaction, without leaking it', async () => {
    await post('domainAccounts', { domains: DOMAIN });

    const set = statements.indexOf('SET LOCAL statement_timeout = 5000');
    const read = statements.findIndex((s) => s.includes('FROM "User"'));
    const begin = statements.lastIndexOf('begin', set);
    const end = statements.indexOf('commit', set);
    expect(set).toBeGreaterThan(-1);
    // SET LOCAL only binds inside a transaction, and only the statements after it in that one.
    expect(begin).toBeGreaterThan(-1);
    expect(statements.slice(begin + 1, set)).not.toContain('commit');
    expect(read).toBeGreaterThan(set);
    expect(read).toBeLessThan(end);
    // The pooled connection is back on the server default once the transaction ends.
    const { rows } = await rawQuery<{ statement_timeout: string }>('SHOW statement_timeout');
    expect(rows[0].statement_timeout).toBe('0');
  });

  it('degrades a broken search to a message, still on record', async () => {
    await insertUser(1, `live@${DOMAIN}`);
    failNextUserRead = new Error('connection terminated');

    const r = await post('domainAccounts', { domains: DOMAIN });
    expect(r.status).toBe(503);
    expect(String(payload(r).domainError)).toMatch(/rest of Bulk Ban still works/);
    // The failed attempt is still on record, though it returned nothing.
    expect((await auditRows())[0]).toMatchObject({
      userId: ADMIN.id,
      details: { domains: [DOMAIN], resultCount: 0, failed: true },
    });
  });
});

describe('logs', () => {
  it('never carry the search terms when a failed lookup cannot be recorded either', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    errors.mockClear();
    failNextUserRead = new Error('connection terminated');
    await pg.exec(`ALTER TABLE "ModActivity" RENAME TO "ModActivityGone"`);
    try {
      const r = await post('domainAccounts', {
        domains: DOMAIN,
        localPart: 'secretlocal',
        usernamePrefix: 'secretname',
      });
      expect(r.status).toBe(503);
    } finally {
      await pg.exec(`ALTER TABLE "ModActivityGone" RENAME TO "ModActivity"`);
    }
    // Both failures were logged, and neither log call carries a term the moderator searched.
    expect(errors.mock.calls).toHaveLength(2);
    const logged = JSON.stringify(errors.mock.calls, (_k, v) =>
      v instanceof Error ? v.message : v
    );
    for (const term of [DOMAIN, 'secretlocal', 'secretname']) expect(logged).not.toContain(term);
  });
});

describe('the indexes', () => {
  const DOMAIN_EXPR = `lower(substring(email from '@(.+)$'))`;
  const LOCAL_EXPR = `regexp_replace(lower(split_part(split_part(email, '@', 1), '+', 1)), '[._-]', '', 'g')`;

  it('are keyed on the exact expressions the lookup emits', async () => {
    await post('domainAccounts', { domains: DOMAIN, localPart: 'abcd' });
    const emitted = statements.find((s) => s.includes('CROSS JOIN LATERAL'))!;
    const migration = readFileSync(MIGRATION, 'utf8');
    for (const expr of [DOMAIN_EXPR, LOCAL_EXPR]) {
      expect(emitted).toContain(expr);
      expect(migration).toContain(`(${expr})`);
    }
  });

  // Which of the three PGlite picks on 300 rows is cost noise; that the lookup can use one at all is
  // the regression this guards. Which one wins at prod scale is the replica EXPLAIN's question.
  it('let the census and the hidden-banned walk avoid scanning User', async () => {
    for (let i = 1; i <= 300; i++) await insertUser(i, `u${i}@d${i % 30}.invalid`);
    await pg.exec(`ANALYZE "User"`);
    const searches: Record<string, string>[] = [
      { domains: 'd1.invalid' },
      { domains: 'd1.invalid', hideBanned: 'true' },
    ];
    for (const fields of searches) {
      statements.length = 0;
      params.length = 0;
      await post('domainAccounts', fields);
      const at = statements.findIndex(
        (s) => s.includes('CROSS JOIN LATERAL') && s.includes('u.email')
      );
      const plan = (
        await rawQuery<{ 'QUERY PLAN': string }>(`EXPLAIN ${statements[at]}`, params[at])
      ).rows
        .map((r) => r['QUERY PLAN'])
        .join('\n');
      expect(plan).toMatch(/Index Scan on "User_email_domain_\w+_idx"/);
      expect(plan).not.toMatch(/Seq Scan on "User"/);
    }
  });

  it('let a local-part search use the local-part index', async () => {
    // One domain, so the domain alone is not selective and only the local-part range narrows it.
    await pg.query(
      `INSERT INTO "User" (id, username, email)
       SELECT g, 'u' || g, md5(g::text) || '@' || $1 FROM generate_series(1, 2000) g`,
      [DOMAIN]
    );
    await pg.exec(`ANALYZE "User"`);
    statements.length = 0;
    params.length = 0;
    await post('domainAccounts', { domains: DOMAIN, localPart: 'abcd' });
    const at = statements.findIndex(
      (s) => s.includes('CROSS JOIN LATERAL') && s.includes('u.email')
    );
    const plan = (
      await rawQuery<{ 'QUERY PLAN': string }>(`EXPLAIN ${statements[at]}`, params[at])
    ).rows
      .map((r) => r['QUERY PLAN'])
      .join('\n');
    expect(plan).toMatch(/"User_email_domain_local_idx"/);
    expect(plan).not.toMatch(/Seq Scan on "User"/);
  });
});

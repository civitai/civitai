import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ITEM_HOLDER_LOCK_CLASS } from '@civitai/shared/item-holder-lock';

/**
 * regwrites.hq_grant_survey_badge_v1, the registered write Civitai HQ calls to grant the survey's team badge. Runs the
 * migration itself, as a non-superuser table owner, against a Postgres stand-in with the real roles: regwrite_owner
 * (the function's NOLOGIN owner, column grants only) and hq_regwrites (EXECUTE on the function, nothing else).
 * The eligibility rules it pins are the ones the migration's header states.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const MIGRATION_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/civitai-db-schema/prisma/migrations/20271231191700_hq_grant_survey_badge/migration.sql'
);
const MIGRATION = readFileSync(MIGRATION_PATH, 'utf8');
const FN = 'regwrites.hq_grant_survey_badge_v1';

const BLUE = 9001;
const GREEN = 9002;
const PINK = 9003;
const YELLOW = 9004;
const MAP = { Blue: BLUE, Green: GREEN, Pink: PINK, Yellow: YELLOW };
const OTHER_BADGE = 9010;
const SHOP_BADGE = 9011;
const BOX_BADGE = 9012;
const PAID_BADGE = 9013;
const NAMEPLATE = 9014;
const CAP_BLUE = 8001;
const CAP_GREEN = 8002;
const CAP_PINK = 8003;
const CAP_YELLOW = 8004;
const CAP_PURPLE = 8005; // a basic cap that is not one of the four join caps (a later restock, say)
const CAP_GREEN_BADGE_TYPE = 8006; // birthday2026 basic Green, but a Badge rather than a ContentDecoration
const ITEM_GREEN_FANCY = 8010; // design 'fancy': a team item, not a join cap
const CAP_OTHER_EVENT = 8020;

const BLUE_JOINER = 11;
const HOLDER = 12; // joined Blue, already holds the Blue badge
const BANNED = 13;
const DELETED = 14;
const HOLDER_OTHER_KEY = 15; // joined Pink, holds the Pink badge under another claimKey
const NO_TEAM = 16; // never joined
const TWO_CAPS = 17; // join caps of two teams
const MIXED_ITEMS = 18; // Yellow join cap, plus a Green team item
const OTHER_EVENT_ONLY = 19;
const PURPLE = 20;
const HOLDS_OTHER_TEAM_BADGE = 21; // joined Green, holds the Blue badge
const GIFTED_CAP = 22; // holds a Blue join cap under another claimKey only (a gift, not a join)
const MISSING = 99;

const TABLE_OWNER = 'civitai_owner';

const CAPS: Record<string, number> = {
  [CAP_BLUE]: BLUE,
  [CAP_GREEN]: GREEN,
  [CAP_PINK]: PINK,
  [CAP_YELLOW]: YELLOW,
};

/** The migration with its BADGE_MAP (once, the guard) and JOIN_CAPS (twice) replaced. */
function migrationFor(map: Record<string, number>, caps: Record<string, number> = CAPS) {
  const badgeMarker = /CONSTANT jsonb := '{[^']*}'; -- BADGE_MAP/g;
  const capsMarker = /CONSTANT jsonb := '{[^']*}'; -- JOIN_CAPS/g;
  const nb = MIGRATION.match(badgeMarker)?.length ?? 0;
  const nc = MIGRATION.match(capsMarker)?.length ?? 0;
  if (nb !== 1 || nc !== 2)
    throw new Error(`expected 1 BADGE_MAP and 2 JOIN_CAPS markers, found ${nb} and ${nc}`);
  return MIGRATION.replace(
    badgeMarker,
    `CONSTANT jsonb := '${JSON.stringify(map)}'; -- BADGE_MAP`
  ).replace(capsMarker, `CONSTANT jsonb := '${JSON.stringify(caps)}'; -- JOIN_CAPS`);
}

let pg: PGlite;

async function asRole<T>(role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec('RESET ROLE');
  }
}

/** Apply the migration as the table owner (not a superuser), the way the file asks to be applied. */
async function applyAsOwner(sqlText: string) {
  await pg.exec(`SET ROLE ${TABLE_OWNER}`);
  try {
    await pg.exec(sqlText);
  } catch (err) {
    // the file is one transaction: end the aborted one so the session can go on
    await pg.exec('ROLLBACK');
    throw err;
  } finally {
    await pg.exec('RESET ROLE');
  }
}

type Row = {
  granted: number;
  obtained_at: string | null;
  cosmetic_id: number | null;
  outcome: string;
};

const call = (userId: number | null, dry = false) =>
  asRole('hq_regwrites', async () => {
    const res = await pg.query<Row>(
      `SELECT granted, obtained_at::text AS obtained_at, cosmetic_id, outcome FROM ${FN}($1::int, $2::boolean)`,
      [userId, dry]
    );
    return res.rows[0];
  });

const none = (outcome: string) => ({ granted: 0, obtained_at: null, cosmetic_id: null, outcome });

/** The survey badges a user holds. */
const badges = async (userId: number) =>
  (
    await pg.query<{ c: number }>(
      `SELECT "cosmeticId" AS c FROM "UserCosmetic" WHERE "userId" = $1 AND "cosmeticId" = ANY($2::int[]) ORDER BY 1`,
      [userId, Object.values(MAP)]
    )
  ).rows.map((r) => r.c);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE ROLE ${TABLE_OWNER} NOLOGIN;
    GRANT USAGE, CREATE ON SCHEMA public TO ${TABLE_OWNER};
    SET ROLE ${TABLE_OWNER};
    CREATE TYPE "CosmeticType" AS ENUM ('Badge', 'NamePlate', 'ContentDecoration', 'ProfileDecoration');
    CREATE TABLE "User" (
      id SERIAL PRIMARY KEY,
      username TEXT,
      email TEXT,
      "bannedAt" TIMESTAMP(3),
      "deletedAt" TIMESTAMP(3)
    );
    CREATE TABLE "Cosmetic" (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      type "CosmeticType" NOT NULL,
      "productId" TEXT,
      data JSONB
    );
    CREATE TABLE "UserCosmetic" (
      "userId" INTEGER NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
      "cosmeticId" INTEGER NOT NULL REFERENCES "Cosmetic"(id) ON DELETE CASCADE,
      "obtainedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "equippedAt" TIMESTAMP(3),
      data JSONB,
      "claimKey" TEXT NOT NULL DEFAULT 'claimed',
      "equippedToId" INTEGER,
      "forId" INTEGER,
      remaining INTEGER,
      CONSTRAINT "UserCosmetic_pkey" PRIMARY KEY ("userId", "cosmeticId", "claimKey")
    );
    CREATE TABLE "CosmeticShopItem" (id SERIAL PRIMARY KEY, "cosmeticId" INTEGER);
    CREATE TABLE "ItemDefinition" (id SERIAL PRIMARY KEY, type TEXT NOT NULL, "cosmeticId" INTEGER UNIQUE);
    RESET ROLE;

    -- DevOps step A, as in the migration's header
    CREATE SCHEMA regwrites AUTHORIZATION ${TABLE_OWNER};
    REVOKE ALL ON SCHEMA regwrites FROM PUBLIC;
    CREATE ROLE regwrite_owner NOLOGIN;
    GRANT USAGE, CREATE ON SCHEMA regwrites TO regwrite_owner;
    GRANT USAGE ON SCHEMA public TO regwrite_owner;
    GRANT SELECT (id, "bannedAt", "deletedAt") ON "User" TO regwrite_owner;
    GRANT SELECT ("userId", "cosmeticId", "claimKey") ON "UserCosmetic" TO regwrite_owner;
    GRANT INSERT ("userId", "cosmeticId", "claimKey", "obtainedAt") ON "UserCosmetic" TO regwrite_owner;
    GRANT regwrite_owner TO ${TABLE_OWNER};

    -- DevOps step B. USAGE on public is granted here though prod's caller doesn't need it, so the table denials
    -- below are the table grants' doing, not the schema's.
    CREATE ROLE hq_regwrites LOGIN;
    GRANT USAGE ON SCHEMA regwrites TO hq_regwrites;
    GRANT USAGE ON SCHEMA public TO hq_regwrites;
  `);
  const cap = (
    id: number,
    team: string,
    design = 'basic',
    event = 'birthday2026',
    type = 'ContentDecoration'
  ) => `(${id}, 'cap ${id}', '${type}', NULL, '${JSON.stringify({ event, team, design })}')`;
  await pg.exec(`
    INSERT INTO "Cosmetic" (id, name, type, "productId", data) VALUES
      (${BLUE}, 'Survey badge Blue', 'Badge', NULL, NULL),
      (${GREEN}, 'Survey badge Green', 'Badge', NULL, NULL),
      (${PINK}, 'Survey badge Pink', 'Badge', NULL, NULL),
      (${YELLOW}, 'Survey badge Yellow', 'Badge', NULL, NULL),
      (${OTHER_BADGE}, 'Another badge', 'Badge', NULL, NULL),
      (${SHOP_BADGE}, 'Shop badge', 'Badge', NULL, NULL),
      (${BOX_BADGE}, 'Box badge', 'Badge', NULL, NULL),
      (${PAID_BADGE}, 'Paid badge', 'Badge', 'prod_123', NULL),
      (${NAMEPLATE}, 'A nameplate', 'NamePlate', NULL, NULL),
      ${cap(CAP_BLUE, 'Blue')}, ${cap(CAP_GREEN, 'Green')}, ${cap(CAP_PINK, 'Pink')}, ${cap(
    CAP_YELLOW,
    'Yellow'
  )},
      ${cap(CAP_PURPLE, 'Purple')}, ${cap(ITEM_GREEN_FANCY, 'Green', 'fancy')},
      ${cap(CAP_GREEN_BADGE_TYPE, 'Green', 'basic', 'birthday2026', 'Badge')},
      ${cap(CAP_OTHER_EVENT, 'Blue', 'basic', 'halloween2026')};
    INSERT INTO "CosmeticShopItem" ("cosmeticId") VALUES (${SHOP_BADGE});
    INSERT INTO "ItemDefinition" (type, "cosmeticId") VALUES ('Cosmetic', ${BOX_BADGE});
  `);
  // hq_regwrites exists before the file is applied here, so its grant block runs.
  await applyAsOwner(migrationFor(MAP));
});

afterAll(() => pg?.close());

beforeEach(async () => {
  const users = [
    BLUE_JOINER,
    HOLDER,
    HOLDER_OTHER_KEY,
    NO_TEAM,
    TWO_CAPS,
    MIXED_ITEMS,
    OTHER_EVENT_ONLY,
    PURPLE,
    HOLDS_OTHER_TEAM_BADGE,
    GIFTED_CAP,
  ];
  await pg.exec(`
    TRUNCATE "UserCosmetic";
    DELETE FROM "User";
    INSERT INTO "User" (id, username) VALUES ${users.map((u) => `(${u}, 'u${u}')`).join(', ')};
    INSERT INTO "User" (id, username, "bannedAt", "deletedAt") VALUES
      (${BANNED}, 'banned', now(), NULL),
      (${DELETED}, 'deleted', NULL, now());
    INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey", "obtainedAt") VALUES
      (${BLUE_JOINER}, ${CAP_BLUE}, 'claimed', '2026-11-20'),
      (${HOLDER}, ${CAP_BLUE}, 'claimed', '2026-11-20'),
      (${HOLDER}, ${BLUE}, 'claimed', '2026-12-01'),
      (${HOLDER_OTHER_KEY}, ${CAP_PINK}, 'claimed', '2026-11-20'),
      (${HOLDER_OTHER_KEY}, ${PINK}, 'event-2026', '2026-12-01'),
      (${BANNED}, ${CAP_GREEN}, 'claimed', '2026-11-20'),
      (${DELETED}, ${CAP_GREEN}, 'claimed', '2026-11-20'),
      (${TWO_CAPS}, ${CAP_BLUE}, 'claimed', '2026-11-20'),
      (${TWO_CAPS}, ${CAP_GREEN}, 'claimed', '2026-11-21'),
      (${MIXED_ITEMS}, ${CAP_YELLOW}, 'claimed', '2026-11-20'),
      (${MIXED_ITEMS}, ${ITEM_GREEN_FANCY}, 'claimed', '2026-11-22'),
      (${OTHER_EVENT_ONLY}, ${CAP_OTHER_EVENT}, 'claimed', '2026-10-20'),
      (${PURPLE}, ${CAP_PURPLE}, 'claimed', '2026-11-20'),
      (${HOLDS_OTHER_TEAM_BADGE}, ${CAP_GREEN}, 'claimed', '2026-11-20'),
      (${HOLDS_OTHER_TEAM_BADGE}, ${BLUE}, 'claimed', '2026-12-01'),
      (${GIFTED_CAP}, ${CAP_BLUE}, 'gift-2026', '2026-11-20'),
      (${BLUE_JOINER}, ${CAP_GREEN}, 'gift-2026', '2026-11-20');
  `);
});

describe('hq_grant_survey_badge_v1: what it grants', () => {
  it("grants a joiner their team's badge once, then held on repeat", async () => {
    const first = await call(BLUE_JOINER);
    expect(first).toMatchObject({ granted: 1, cosmetic_id: BLUE, outcome: 'granted' });
    expect(first.obtained_at).not.toBeNull();
    expect(await badges(BLUE_JOINER)).toEqual([BLUE]);

    expect(await call(BLUE_JOINER)).toEqual(none('held'));
    expect(await badges(BLUE_JOINER)).toEqual([BLUE]);
  });

  it('returns the obtainedAt it wrote, under claimKey claimed', async () => {
    const { obtained_at } = await call(BLUE_JOINER);
    const row = await pg.query<{ at: string; key: string }>(
      `SELECT "obtainedAt"::text AS at, "claimKey" AS key FROM "UserCosmetic" WHERE "userId" = $1 AND "cosmeticId" = $2`,
      [BLUE_JOINER, BLUE]
    );
    expect(row.rows).toEqual([{ at: obtained_at, key: 'claimed' }]);
  });

  it('keys the team on the join cap, not on other team items', async () => {
    expect(await call(MIXED_ITEMS)).toMatchObject({ granted: 1, cosmetic_id: YELLOW });
    expect(await badges(MIXED_ITEMS)).toEqual([YELLOW]);
  });

  it("counts only a join cap held under claimKey 'claimed'", async () => {
    // GIFTED_CAP holds a Blue cap only as a gift; BLUE_JOINER also holds a gifted Green cap, which must not make
    // their team ambiguous.
    expect(await call(GIFTED_CAP)).toEqual(none('no_team'));
    expect(await call(BLUE_JOINER)).toMatchObject({ granted: 1, cosmetic_id: BLUE });
  });

  it('works for a caller with no USAGE on public, as on prod', async () => {
    await pg.exec(
      'REVOKE USAGE ON SCHEMA public FROM PUBLIC; REVOKE USAGE ON SCHEMA public FROM hq_regwrites'
    );
    try {
      const priv = await pg.query<{ u: boolean }>(
        `SELECT has_schema_privilege('hq_regwrites', 'public', 'USAGE') AS u`
      );
      expect(priv.rows).toEqual([{ u: false }]);
      expect(await call(BLUE_JOINER)).toMatchObject({ granted: 1, cosmetic_id: BLUE });
    } finally {
      await pg.exec(
        'GRANT USAGE ON SCHEMA public TO PUBLIC; GRANT USAGE ON SCHEMA public TO hq_regwrites'
      );
    }
  });

  it('gives held to anyone already holding any of the four, under any claimKey', async () => {
    expect(await call(HOLDER)).toEqual(none('held'));
    expect(await call(HOLDER_OTHER_KEY)).toEqual(none('held'));
    expect(await call(HOLDS_OTHER_TEAM_BADGE)).toEqual(none('held'));
    expect(await badges(HOLDS_OTHER_TEAM_BADGE)).toEqual([BLUE]);
  });

  it('gives ineligible to banned, deleted and missing users, and writes nothing', async () => {
    for (const id of [BANNED, DELETED, MISSING]) {
      expect(await call(id)).toEqual(none('ineligible'));
      expect(await badges(id)).toEqual([]);
    }
  });

  it('grants nothing without a team, with two teams, or with a team outside the map', async () => {
    expect(await call(NO_TEAM)).toEqual(none('no_team'));
    expect(await call(OTHER_EVENT_ONLY)).toEqual(none('no_team'));
    expect(await call(TWO_CAPS)).toEqual(none('ambiguous_team'));
    expect(await call(PURPLE)).toEqual(none('no_team'));
    for (const id of [NO_TEAM, OTHER_EVENT_ONLY, TWO_CAPS, PURPLE])
      expect(await badges(id)).toEqual([]);
  });

  it('dry reports would_grant with the team badge and writes nothing', async () => {
    expect(await call(BLUE_JOINER, true)).toEqual({
      granted: 1,
      obtained_at: null,
      cosmetic_id: BLUE,
      outcome: 'would_grant',
    });
    expect(await badges(BLUE_JOINER)).toEqual([]);
    expect(await call(HOLDER, true)).toEqual(none('held'));
    expect(await call(BANNED, true)).toEqual(none('ineligible'));
    expect(await call(NO_TEAM, true)).toEqual(none('no_team'));
  });

  it('refuses a null, zero or negative user id, and a null dry', async () => {
    for (const id of [null, 0, -5]) {
      await expect(call(id)).rejects.toThrow(/bad user id/);
    }
    await expect(
      asRole('hq_regwrites', () => pg.query(`SELECT * FROM ${FN}(${BLUE_JOINER}, NULL)`))
    ).rejects.toThrow(/dry must be true or false/);
  });

  it('writes only the one team badge row', async () => {
    const before = (await pg.query<{ n: number }>('SELECT count(*)::int AS n FROM "UserCosmetic"'))
      .rows[0].n;
    await call(BLUE_JOINER);
    const after = (await pg.query<{ n: number }>('SELECT count(*)::int AS n FROM "UserCosmetic"'))
      .rows[0].n;
    expect(after - before).toBe(1);
  });
});

describe('hq_grant_survey_badge_v1: what the caller cannot do', () => {
  it('lets hq_regwrites run the function but touch no table directly', async () => {
    for (const statement of [
      `INSERT INTO public."UserCosmetic" ("userId", "cosmeticId") VALUES (${BLUE_JOINER}, ${OTHER_BADGE})`,
      `SELECT 1 FROM public."UserCosmetic" LIMIT 1`,
      `SELECT 1 FROM public."User" LIMIT 1`,
      `SELECT 1 FROM public."Cosmetic" LIMIT 1`,
      `DELETE FROM public."UserCosmetic"`,
      `UPDATE public."User" SET "bannedAt" = NULL`,
    ]) {
      await asRole('hq_regwrites', async () => {
        await expect(pg.query(statement)).rejects.toThrow(/permission denied/);
      });
    }
  });

  it('is not executable by PUBLIC', async () => {
    // stranger may use the schema, so the denial below is the function's REVOKE, not the schema's
    await pg.exec('CREATE ROLE stranger; GRANT USAGE ON SCHEMA regwrites TO stranger');
    try {
      await asRole('stranger', async () => {
        await expect(pg.query(`SELECT * FROM ${FN}(${BLUE_JOINER})`)).rejects.toThrow(
          /permission denied for function/
        );
      });
    } finally {
      await pg.exec('REVOKE USAGE ON SCHEMA regwrites FROM stranger; DROP ROLE stranger');
    }
  });

  it('refuses a second live call in one transaction (a lock-table flood)', async () => {
    // SET ROLE inside the transaction: the ROLLBACK undoes it, and nothing runs in the aborted transaction
    await pg.exec('BEGIN; SET ROLE hq_regwrites');
    try {
      await pg.query(`SELECT * FROM ${FN}(${BLUE_JOINER}, false)`);
      await expect(pg.query(`SELECT * FROM ${FN}(${MIXED_ITEMS}, false)`)).rejects.toThrow(
        /one live call per transaction/
      );
    } finally {
      await pg.exec('ROLLBACK');
    }
    expect(await call(MIXED_ITEMS)).toMatchObject({ granted: 1, cosmetic_id: YELLOW });
  });

  it('refuses a live call outside READ COMMITTED, and allows dry', async () => {
    await pg.exec('BEGIN ISOLATION LEVEL REPEATABLE READ; SET ROLE hq_regwrites');
    try {
      await expect(pg.query(`SELECT * FROM ${FN}(${BLUE_JOINER}, false)`)).rejects.toThrow(
        /READ COMMITTED/
      );
    } finally {
      await pg.exec('ROLLBACK');
    }
    await pg.exec('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      const res = await asRole('hq_regwrites', () =>
        pg.query<Row>(`SELECT outcome FROM ${FN}(${BLUE_JOINER}, true)`)
      );
      expect(res.rows[0].outcome).toBe('would_grant');
    } finally {
      await pg.exec('ROLLBACK');
    }
  });

  it('accepts the call as HQ makes it, with untyped parameters', async () => {
    const res = await asRole('hq_regwrites', () =>
      pg.query<Row>(`SELECT outcome FROM ${FN}($1, $2)`, [BLUE_JOINER, true])
    );
    expect(res.rows[0].outcome).toBe('would_grant');
  });

  it("cannot be fooled by the caller's TEMP tables", async () => {
    const dbName = (await pg.query<{ d: string }>('SELECT current_database() AS d')).rows[0].d;
    await pg.exec(`GRANT TEMPORARY ON DATABASE ${dbName} TO hq_regwrites`);
    try {
      await asRole('hq_regwrites', async () => {
        await pg.exec(`
          CREATE TEMP TABLE "User" (id int, "bannedAt" timestamp(3), "deletedAt" timestamp(3));
          INSERT INTO "User" VALUES (${BANNED}, NULL, NULL), (${NO_TEAM}, NULL, NULL);
          CREATE TEMP TABLE "UserCosmetic" ("userId" int, "cosmeticId" int);
          INSERT INTO "UserCosmetic" VALUES (${NO_TEAM}, ${CAP_GREEN});
          CREATE TEMP TABLE "Cosmetic" (id int, type text, data jsonb);
        `);
        try {
          const banned = await pg.query<Row>(`SELECT outcome FROM ${FN}(${BANNED}, false)`);
          expect(banned.rows[0].outcome).toBe('ineligible');
          const noTeam = await pg.query<Row>(`SELECT outcome FROM ${FN}(${NO_TEAM}, false)`);
          expect(noTeam.rows[0].outcome).toBe('no_team');
        } finally {
          await pg.exec(
            'DROP TABLE pg_temp."User"; DROP TABLE pg_temp."UserCosmetic"; DROP TABLE pg_temp."Cosmetic";'
          );
        }
      });
      expect(await badges(BANNED)).toEqual([]);
      expect(await badges(NO_TEAM)).toEqual([]);
    } finally {
      await pg.exec(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM hq_regwrites`);
    }
  });

  it('stamps obtainedAt in UTC whatever the session TimeZone', async () => {
    await pg.exec(`
      INSERT INTO "User" (id) VALUES (31), (32);
      INSERT INTO "UserCosmetic" ("userId", "cosmeticId") VALUES (31, ${CAP_BLUE}), (32, ${CAP_PINK});
    `);
    for (const [tz, user] of [
      ['Pacific/Kiritimati', 31],
      ['Etc/GMT+12', 32],
    ] as const) {
      await pg.exec(`SET TimeZone = '${tz}'`);
      try {
        const { obtained_at, granted } = await call(user);
        expect(granted).toBe(1);
        const utcNow = (
          await pg.query<{ now: string }>(`SELECT (now() AT TIME ZONE 'UTC')::text AS now`)
        ).rows[0].now;
        const drift = Math.abs(Date.parse(`${obtained_at}Z`) - Date.parse(`${utcNow}Z`));
        expect(drift).toBeLessThan(60_000);
      } finally {
        await pg.exec('RESET TimeZone');
      }
    }
  });
});

describe('hq_grant_survey_badge_v1: how it is defined', () => {
  it('is owned by regwrite_owner, SECURITY DEFINER, with the pinned search_path and lock_timeout', async () => {
    const res = await pg.query<{ owner: string; secdef: boolean; config: string[] }>(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef, p.proconfig AS config
       FROM pg_proc p WHERE p.oid = '${FN}(int, boolean)'::regprocedure`
    );
    expect(res.rows).toEqual([
      {
        owner: 'regwrite_owner',
        secdef: true,
        config: ['search_path=pg_catalog, pg_temp', 'lock_timeout=2s'],
      },
    ]);
  });

  it('grants EXECUTE to hq_regwrites and no one else but the owner', async () => {
    const res = await pg.query<{ acl: string }>(
      `SELECT unnest(proacl)::text AS acl FROM pg_proc WHERE oid = '${FN}(int, boolean)'::regprocedure`
    );
    const grantees = res.rows.map((r) => r.acl.split('=')[0]).sort();
    expect(grantees).toEqual(['hq_regwrites', 'regwrite_owner']);
  });

  it('writes the same JOIN_CAPS in the guard and the function', () => {
    const values = [...MIGRATION.matchAll(/CONSTANT jsonb := ('[^']*'); -- JOIN_CAPS/g)].map(
      (m) => m[1]
    );
    expect(values).toHaveLength(2);
    expect(new Set(values).size).toBe(1);
  });

  it('takes the lock on the live path only, before every check', async () => {
    // PGlite is one connection, so a second session holding the lock can't be staged here; this pins the order
    // in the installed body instead.
    const body = (
      await pg.query<{ src: string }>(
        `SELECT prosrc AS src FROM pg_proc WHERE oid = '${FN}(int, boolean)'::regprocedure`
      )
    ).rows[0].src;
    const lockAt = body.indexOf('pg_advisory_xact_lock');
    const liveAt = body.indexOf('IF NOT p_dry THEN');
    expect(liveAt).toBeGreaterThanOrEqual(0);
    expect(lockAt).toBeGreaterThan(liveAt);
    expect(body.indexOf('public."User" u')).toBeGreaterThan(lockAt);
    expect(body.indexOf('public."UserCosmetic" uc')).toBeGreaterThan(lockAt);
  });

  it('holds the item-holder lock until the calling transaction ends', async () => {
    await pg.exec('BEGIN');
    try {
      await asRole('hq_regwrites', () => pg.query(`SELECT * FROM ${FN}(${BLUE_JOINER}, false)`));
      const held = await pg.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks
         WHERE locktype = 'advisory' AND classid = ${ITEM_HOLDER_LOCK_CLASS} AND objid = ${BLUE_JOINER}
           AND pid = pg_backend_pid()`
      );
      expect(held.rows[0].n).toBe(1);
    } finally {
      await pg.exec('ROLLBACK');
    }
  });

  it('takes no lock when dry', async () => {
    await pg.exec('BEGIN');
    try {
      await call(BLUE_JOINER, true);
      const held = await pg.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`
      );
      expect(held.rows[0].n).toBe(0);
    } finally {
      await pg.exec('ROLLBACK');
    }
  });
});

describe('the migration guard', () => {
  const swap = (team: keyof typeof MAP, id: number) => ({ ...MAP, [team]: id });
  it.each([
    ['a shop item', swap('Blue', SHOP_BADGE), /cosmetic shop/],
    ['a box item', swap('Green', BOX_BADGE), /ItemDefinition/],
    ['a paid badge', swap('Pink', PAID_BADGE), /not an unsold Badge/],
    ['a nameplate', swap('Yellow', NAMEPLATE), /not an unsold Badge/],
    ['missing ids', { Blue: 1, Green: 2, Pink: 3, Yellow: 4 }, /not an unsold Badge/],
    ['a repeated id', swap('Yellow', BLUE), /distinct/],
    ['three teams', { Blue: BLUE, Green: GREEN, Pink: PINK }, /exactly four/],
  ])('refuses to bind %s', async (_label, map, message) => {
    await expect(applyAsOwner(migrationFor(map))).rejects.toThrow(message);
  });

  it.each([
    [
      'a cap that is not a join cap',
      { ...CAPS, [ITEM_GREEN_FANCY]: GREEN },
      /JOIN_CAPS must name exactly four join caps/,
    ],
    [
      'a cap mapped to another team’s badge',
      { [CAP_BLUE]: GREEN, [CAP_GREEN]: BLUE, [CAP_PINK]: PINK, [CAP_YELLOW]: YELLOW },
      /not the birthday2026 basic join cap/,
    ],
    [
      'another event’s cap',
      { [CAP_OTHER_EVENT]: BLUE, [CAP_GREEN]: GREEN, [CAP_PINK]: PINK, [CAP_YELLOW]: YELLOW },
      /not the birthday2026 basic join cap/,
    ],
    [
      'a team item in place of a join cap',
      { [CAP_BLUE]: BLUE, [ITEM_GREEN_FANCY]: GREEN, [CAP_PINK]: PINK, [CAP_YELLOW]: YELLOW },
      /not the birthday2026 basic join cap/,
    ],
    [
      'a join cap that is not a ContentDecoration',
      { [CAP_BLUE]: BLUE, [CAP_GREEN_BADGE_TYPE]: GREEN, [CAP_PINK]: PINK, [CAP_YELLOW]: YELLOW },
      /not the birthday2026 basic join cap/,
    ],
    [
      'two caps on one badge',
      { [CAP_BLUE]: BLUE, [CAP_GREEN]: BLUE, [CAP_PINK]: PINK, [CAP_YELLOW]: YELLOW },
      /four different badges/,
    ],
  ])('refuses JOIN_CAPS with %s', async (_label, caps, message) => {
    await expect(applyAsOwner(migrationFor(MAP, caps))).rejects.toThrow(message);
  });

  it('refuses the file as committed on a database without its badge ids', async () => {
    await expect(applyAsOwner(MIGRATION)).rejects.toThrow(/Cosmetic 4751 is not an unsold Badge/);
  });

  it.each(['USAGE', 'CREATE'])(
    'refuses when PUBLIC holds %s on the regwrites schema',
    async (priv) => {
      await pg.exec(`GRANT ${priv} ON SCHEMA regwrites TO PUBLIC`);
      try {
        await expect(applyAsOwner(migrationFor(MAP))).rejects.toThrow(
          /PUBLIC holds USAGE or CREATE/
        );
      } finally {
        await pg.exec(`REVOKE ${priv} ON SCHEMA regwrites FROM PUBLIC`);
      }
    }
  );

  it.each(['regwrite_owner', TABLE_OWNER])(
    'refuses when hq_regwrites is a member of %s',
    async (role) => {
      // The fixture makes the applying role a member of regwrite_owner, so membership in the applying role would
      // also trip the regwrite_owner check; cut that link for the TABLE_OWNER case so only its own check can fire.
      const viaOwnerOnly = role === TABLE_OWNER;
      if (viaOwnerOnly) await pg.exec(`REVOKE regwrite_owner FROM ${TABLE_OWNER}`);
      await pg.exec(`GRANT ${role} TO hq_regwrites`);
      try {
        const m = await pg.query<{ m: boolean }>(
          `SELECT pg_has_role('hq_regwrites', 'regwrite_owner', 'MEMBER') AS m`
        );
        expect(m.rows).toEqual([{ m: !viaOwnerOnly }]);
        await expect(applyAsOwner(migrationFor(MAP))).rejects.toThrow(/hq_regwrites is a member/);
      } finally {
        await pg.exec(`REVOKE ${role} FROM hq_regwrites`);
        if (viaOwnerOnly) await pg.exec(`GRANT regwrite_owner TO ${TABLE_OWNER}`);
      }
    }
  );

  it('refuses when hq_regwrites may CREATE in the regwrites schema', async () => {
    await pg.exec('GRANT CREATE ON SCHEMA regwrites TO hq_regwrites');
    try {
      await expect(applyAsOwner(migrationFor(MAP))).rejects.toThrow(/holds CREATE/);
    } finally {
      await pg.exec('REVOKE CREATE ON SCHEMA regwrites FROM hq_regwrites');
    }
  });

  it('refuses a superuser', async () => {
    await expect(pg.exec(migrationFor(MAP))).rejects.toThrow(/not a superuser/);
    await pg.exec('ROLLBACK');
  });

  it('is one explicit transaction, so psql -f never leaves the function live with PUBLIC EXECUTE', () => {
    // pg.exec sends the file as one simple query (one implicit transaction) either way, so the BEGIN/COMMIT that
    // protects a statement-by-statement apply (psql -f) is pinned on the text itself.
    const statements = MIGRATION.replace(/^\s*--.*$/gm, '').trim();
    expect(statements.startsWith('BEGIN;')).toBe(true);
    expect(statements.endsWith('COMMIT;')).toBe(true);
    expect(
      statements.match(/^[ \t]*(BEGIN|COMMIT|ROLLBACK)[ \t]*;/gm)?.map((s) => s.trim())
    ).toEqual(['BEGIN;', 'COMMIT;']);
  });

  it('aborts the file when the owner role does not exist', async () => {
    const renamed = migrationFor(MAP)
      .replaceAll('hq_grant_survey_badge_v1', 'hq_grant_test_absent_owner')
      .replace('OWNER TO regwrite_owner', 'OWNER TO regwrite_owner_absent');
    await expect(applyAsOwner(renamed)).rejects.toThrow(/regwrite_owner_absent/);
  });
});

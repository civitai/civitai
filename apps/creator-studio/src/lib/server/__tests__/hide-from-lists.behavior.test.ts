import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

type Fragment = { strings: readonly string[]; values: unknown[] };
type Ident = { ident: string };

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

// kysely's `sql` tag, rendered to the statement Postgres receives and run on PGlite, so the "hide me from
// reaction lists" predicate is checked against real rows rather than read as text.
vi.mock('@civitai/db/kysely', () => {
  const render = (f: Fragment, params: unknown[]): string =>
    f.strings.reduce((out, s, i) => {
      if (i === f.values.length) return out + s;
      const v = f.values[i];
      if (v && typeof v === 'object' && 'ident' in v) return out + s + (v as Ident).ident;
      if (v && typeof v === 'object' && 'strings' in v)
        return out + s + render(v as Fragment, params);
      params.push(v);
      return `${out}${s}$${params.length}`;
    }, '');
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const frag: Fragment & { execute: () => Promise<{ rows: unknown[] }> } = {
      strings,
      values,
      execute: async () => {
        const params: unknown[] = [];
        const text = render(frag, params);
        return { rows: (await holder.db.query(text, params)).rows };
      },
    };
    return frag;
  };
  sql.table = (name: string): Ident => ({ ident: `"${name}"` });
  sql.ref = (name: string): Ident => ({
    ident: name
      .split('.')
      .map((p) => `"${p}"`)
      .join('.'),
  });
  sql.lit = (value: number | string): Ident => ({
    ident: typeof value === 'string' ? `'${value.replace(/'/g, "''")}'` : String(value),
  });
  return { sql };
});

vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));

const notCounted = vi.hoisted(() => ({ ids: [] as number[], reads: 0 }));
vi.mock('$lib/server/metric-excluded-users', () => ({
  getMetricExcludedUserIds: async () => {
    notCounted.reads++;
    return notCounted.ids;
  },
}));

const { getReactors, imageAudienceListable } = await import('../reactors');
const { getCollectors } = await import('../collectors');
const { REACTORS_PAGE_SIZE } = await import('$lib/analytics/reactors');

const OWNER = 42;
const IMAGE = 900;
const LISTED = 30;
const HIDDEN = 20;
const OPTED_BACK_IN = 10;

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    CREATE TABLE "User" (
      id int PRIMARY KEY, username text, "deletedAt" timestamp, "bannedAt" timestamp,
      "profilePictureId" int, settings jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int, ingestion text, "nsfwLevel" int, url text, "blockedFor" text,
      "needsReview" text
    );
    CREATE TABLE "ImageReaction" ("imageId" int, "userId" int, reaction text, "createdAt" timestamp DEFAULT now());
    CREATE TABLE "Article" (id int PRIMARY KEY, "userId" int);
    CREATE TABLE "ArticleReaction" ("articleId" int, "userId" int, reaction text, "createdAt" timestamp);
    CREATE TABLE "UserEngagement" ("userId" int, "targetUserId" int, type text);
    CREATE TABLE "Collection" (
      id int PRIMARY KEY, "userId" int, read text, availability text, mode text, name text DEFAULT 'Faves'
    );
    CREATE TABLE "CollectionItem" (
      "collectionId" int, "imageId" int, status text, "addedById" int, "createdAt" timestamp DEFAULT now()
    );
    INSERT INTO "User" (id, username, settings) VALUES
      (${OWNER}, 'owner', '{}'),
      (${LISTED}, 'listed', '{"hideFromCreatorShowcase": true}'),
      (${HIDDEN}, 'hidden', '{"hideFromReactionLists": true}'),
      (${OPTED_BACK_IN}, 'back', '{"hideFromReactionLists": false}');
    INSERT INTO "Image" (id, "userId") VALUES (${IMAGE}, ${OWNER});
    INSERT INTO "ImageReaction" ("imageId", "userId", reaction) VALUES
      (${IMAGE}, ${LISTED}, 'Like'), (${IMAGE}, ${HIDDEN}, 'Like'), (${IMAGE}, ${OPTED_BACK_IN}, 'Like');
    INSERT INTO "Collection" VALUES
      (1, ${LISTED}, 'Public', 'Public', NULL),
      (2, ${HIDDEN}, 'Public', 'Public', NULL),
      (3, ${OPTED_BACK_IN}, 'Public', 'Public', NULL);
    INSERT INTO "CollectionItem" ("collectionId", "imageId", status, "addedById") VALUES
      (1, ${IMAGE}, 'ACCEPTED', ${LISTED}),
      (2, ${IMAGE}, 'ACCEPTED', ${HIDDEN}),
      (3, ${IMAGE}, 'ACCEPTED', ${OPTED_BACK_IN});
  `);
});

describe('Creator Studio "Who reacted" and reactions from before the lists launched', () => {
  const PRE_IMAGE = 901;
  const ARTICLE = 700;
  const BEFORE = '2026-09-23 17:07:39';
  const AT_LAUNCH = '2026-09-23 17:07:40';
  const QUIET = 60;
  const OPTED_IN = 50;
  const OPTED_IN_BUT_HIDDEN = 40;
  const AFTER = 31;
  const reactors = async (entity: 'image' | 'article', id: number) =>
    (
      await getReactors(holder.db as never, OWNER, entity, id, {
        reaction: 'Like',
        cursor: null,
      } as never)
    )?.reactors.map((r) => r.userId);

  beforeAll(async () => {
    await holder.db.exec(`
      INSERT INTO "User" (id, username, settings) VALUES
        (${QUIET}, 'quiet', '{}'),
        (${OPTED_IN}, 'optin', '{"showPreLaunchReactions": true}'),
        (${OPTED_IN_BUT_HIDDEN}, 'both', '{"showPreLaunchReactions": true, "hideFromReactionLists": true}'),
        (${AFTER}, 'after', '{}');
      INSERT INTO "Image" (id, "userId") VALUES (${PRE_IMAGE}, ${OWNER});
      INSERT INTO "Article" VALUES (${ARTICLE}, ${OWNER});
      INSERT INTO "ImageReaction" ("imageId", "userId", reaction, "createdAt") VALUES
        (${PRE_IMAGE}, ${QUIET}, 'Like', '${BEFORE}'),
        (${PRE_IMAGE}, ${OPTED_IN}, 'Like', '${BEFORE}'),
        (${PRE_IMAGE}, ${OPTED_IN_BUT_HIDDEN}, 'Like', '${BEFORE}'),
        (${PRE_IMAGE}, ${AFTER}, 'Like', '${AT_LAUNCH}'),
        (${PRE_IMAGE}, ${OWNER}, 'Like', '${BEFORE}');
      INSERT INTO "ArticleReaction" VALUES (${ARTICLE}, ${QUIET}, 'Like', '${BEFORE}');
    `);
  });

  afterEach(() =>
    holder.db.exec(`UPDATE "User" SET settings = '{}' WHERE id IN (${QUIET}, ${AFTER})`)
  );

  it('leaves out an older image reaction by default, still in the count', async () => {
    const page = await getReactors(holder.db as never, OWNER, 'image', PRE_IMAGE, {
      reaction: 'Like',
      cursor: null,
    } as never);
    expect(page?.reactors.map((r) => r.userId)).toEqual([OPTED_IN, OWNER, AFTER]);
    expect(page?.counts.Like).toBe(5);
    expect(page?.hidden).toBe(2);
  });

  it('lists the same older reaction once its reactor opts in', async () => {
    await holder.db.exec(
      `UPDATE "User" SET settings = '{"showPreLaunchReactions": true}' WHERE id = ${QUIET}`
    );
    expect(await reactors('image', PRE_IMAGE)).toEqual([QUIET, OPTED_IN, OWNER, AFTER]);
  });

  it('still hides a newer reaction from someone who opted out of reaction lists', async () => {
    await holder.db.exec(
      `UPDATE "User" SET settings = '{"hideFromReactionLists": true}' WHERE id = ${AFTER}`
    );
    expect(await reactors('image', PRE_IMAGE)).toEqual([OPTED_IN, OWNER]);
  });

  it('leaves article reactions alone', async () => {
    expect(await reactors('article', ARTICLE)).toEqual([QUIET]);
  });
});

describe('Creator Studio lists leave out a user who opted out', () => {
  it('"Who reacted": absent from the list, still in the count', async () => {
    const page = await getReactors(holder.db as never, OWNER, 'image', IMAGE, {
      reaction: 'Like',
      cursor: null,
    } as never);
    expect(page?.reactors.map((r) => r.userId)).toEqual([LISTED, OPTED_BACK_IN]);
    expect(page?.counts.Like).toBe(3);
    expect(page?.hidden).toBe(1);
  });

  it('"Who collected": absent from the list, still in the total', async () => {
    const page = await getCollectors(holder.db as never, OWNER, 'image', IMAGE, null);
    expect(page?.collectors.map((c) => c.userId)).toEqual([LISTED, OPTED_BACK_IN]);
    expect(page?.total).toBe(3);
  });
});

describe('Creator Studio lists on a blocked image', () => {
  // [id, ingestion, blockedFor, listed]
  const CASES: [number, string, string | null, boolean][] = [
    [910, 'Blocked', 'moderated', false],
    [913, 'Blocked', 'tos', false],
    [914, 'Blocked', 'CSAM', false],
    [915, 'Blocked', null, false],
    [911, 'Blocked', 'AiNotVerified', true],
    [912, 'Scanned', 'moderated', true],
    [916, 'Pending', 'moderated', true],
  ];
  const lists = async (imageId: number, ownerId = OWNER) => ({
    reactors: (
      await getReactors(holder.db as never, ownerId, 'image', imageId, {
        reaction: 'Like',
        cursor: null,
      } as never)
    )?.reactors.map((r) => r.userId),
    collectors: (
      await getCollectors(holder.db as never, ownerId, 'image', imageId, null)
    )?.collectors.map((c) => c.userId),
  });

  beforeAll(async () => {
    for (const [id, ingestion, blockedFor] of CASES) {
      await holder.db.query(
        `INSERT INTO "Image" (id, "userId", ingestion, "blockedFor") VALUES ($1, $2, $3, $4)`,
        [id, OWNER, ingestion, blockedFor]
      );
      await holder.db.query(
        `INSERT INTO "ImageReaction" ("imageId", "userId", reaction) VALUES ($1, $2, 'Like')`,
        [id, LISTED]
      );
      await holder.db.query(
        `INSERT INTO "CollectionItem" ("collectionId", "imageId", status, "addedById") VALUES (1, $1, 'ACCEPTED', $2)`,
        [id, LISTED]
      );
    }
  });

  it.each(CASES)('image %i (%s, %s): listed = %s', async (id, ingestion, blockedFor, listed) => {
    expect(await lists(id)).toEqual(
      listed
        ? { reactors: [LISTED], collectors: [LISTED] }
        : { reactors: undefined, collectors: undefined }
    );
    // The page decides whether to render the lists with the same rule, in TypeScript.
    expect(imageAudienceListable({ ingestion, blockedFor })).toBe(listed);
  });

  it('still refuses a caller who does not own the image', async () => {
    expect(await lists(911, 999)).toEqual({ reactors: undefined, collectors: undefined });
  });
});

describe('Creator Studio "Who reacted" leaves out reactors the reaction totals do not count', () => {
  const NC_IMAGE = 920;
  const NC_ARTICLE = 720;
  const COUNTED = 100;
  const NOT_COUNTED = 200;
  const page = (entity: 'image' | 'article', id: number, ownerId = OWNER) =>
    getReactors(holder.db as never, ownerId, entity, id, {
      reaction: 'Like',
      cursor: null,
    } as never);

  beforeAll(async () => {
    await holder.db.exec(`
      INSERT INTO "Image" (id, "userId") VALUES (${NC_IMAGE}, ${OWNER});
      INSERT INTO "Article" VALUES (${NC_ARTICLE}, ${OWNER});
      INSERT INTO "ImageReaction" ("imageId", "userId", reaction) VALUES
        (${NC_IMAGE}, ${COUNTED}, 'Like'), (${NC_IMAGE}, ${NOT_COUNTED}, 'Like');
      INSERT INTO "ArticleReaction" VALUES
        (${NC_ARTICLE}, ${COUNTED}, 'Like', now()), (${NC_ARTICLE}, ${NOT_COUNTED}, 'Like', now());
    `);
  });

  beforeEach(() => {
    notCounted.ids = [];
    notCounted.reads = 0;
  });

  it.each(['image', 'article'] as const)(
    '%s: absent from the list and the tab count; a counted reactor stays',
    async (entity) => {
      notCounted.ids = [NOT_COUNTED];
      const p = await page(entity, entity === 'image' ? NC_IMAGE : NC_ARTICLE);
      expect(p?.reactors.map((r) => r.userId)).toEqual([COUNTED]);
      expect(p?.counts.Like).toBe(1);
      expect(p?.hidden).toBe(0);
    }
  );

  it('still fills a page when the newest reactors are not counted', async () => {
    const image = 921;
    const newest = [5001, 5002, 5003];
    const counted = Array.from({ length: REACTORS_PAGE_SIZE }, (_, i) => 3000 + i);
    await holder.db.exec(`
      INSERT INTO "Image" (id, "userId") VALUES (${image}, ${OWNER});
      INSERT INTO "ImageReaction" ("imageId", "userId", reaction) VALUES
        ${[...counted, ...newest].map((u) => `(${image}, ${u}, 'Like')`).join(', ')};
    `);
    notCounted.ids = newest;
    const p = await page('image', image);
    expect(p?.reactors).toHaveLength(REACTORS_PAGE_SIZE);
    expect(p?.reactors.map((r) => r.userId)).not.toContain(5001);
    expect(p?.counts.Like).toBe(REACTORS_PAGE_SIZE);
    expect(p?.next).toBeNull();
  });

  it('lists and counts everyone when the set is empty', async () => {
    const p = await page('image', NC_IMAGE);
    expect(p?.reactors.map((r) => r.userId)).toEqual([NOT_COUNTED, COUNTED]);
    expect(p?.counts.Like).toBe(2);
  });

  it('does not read the set for a caller who does not own the content', async () => {
    expect(await page('image', NC_IMAGE, 999)).toBeNull();
    expect(notCounted.reads).toBe(0);
  });
});

describe('Creator Studio "Who reacted" and "Who collected" avatars', () => {
  const AV_IMAGE = 930;
  // [userId, the avatar's needsReview, its blockedFor, the avatar served]
  const USERS: [number, string | null, string | null, string | null][] = [
    [300, 'csam', null, null],
    [301, 'minor', null, null],
    [302, null, null, 'av302.jpg'],
    // Any hold: these lists show other users' avatars.
    [303, 'poi', null, null],
    // A rescan moves ingestion back to Scanned but leaves the block reason.
    [304, null, 'moderated', null],
  ];
  const avatars = (rows: { userId: number; image: string | null }[] | undefined) =>
    rows?.map((r) => [r.userId, r.image]);
  const expected = [...USERS].reverse().map(([id, , , image]) => [id, image]);

  beforeAll(async () => {
    await holder.db.exec(`
      INSERT INTO "Image" (id, "userId") VALUES (${AV_IMAGE}, ${OWNER});
      INSERT INTO "Image" (id, "userId", ingestion, "nsfwLevel", url, "needsReview", "blockedFor") VALUES
        ${USERS.map(([u, review, blockedFor]) => `(${u + 10000}, ${u}, 'Scanned', 1, 'av${u}.jpg', ${review ? `'${review}'` : 'NULL'}, ${blockedFor ? `'${blockedFor}'` : 'NULL'})`).join(', ')};
      INSERT INTO "User" (id, username, "profilePictureId") VALUES
        ${USERS.map(([u]) => `(${u}, 'u${u}', ${u + 10000})`).join(', ')};
      INSERT INTO "ImageReaction" ("imageId", "userId", reaction) VALUES
        ${USERS.map(([u]) => `(${AV_IMAGE}, ${u}, 'Like')`).join(', ')};
      INSERT INTO "Collection" VALUES
        ${USERS.map(([u]) => `(${u}, ${u}, 'Public', 'Public', NULL)`).join(', ')};
      INSERT INTO "CollectionItem" ("collectionId", "imageId", status, "addedById") VALUES
        ${USERS.map(([u]) => `(${u}, ${AV_IMAGE}, 'ACCEPTED', ${u})`).join(', ')};
    `);
  });

  it('"Who reacted" hides an avatar under any review hold or carrying a block reason, and keeps the rest', async () => {
    const page = await getReactors(holder.db as never, OWNER, 'image', AV_IMAGE, {
      reaction: 'Like',
      cursor: null,
    } as never);
    expect(avatars(page?.reactors)).toEqual(expected);
  });

  it('"Who collected" hides an avatar under any review hold or carrying a block reason, and keeps the rest', async () => {
    const page = await getCollectors(holder.db as never, OWNER, 'image', AV_IMAGE, null);
    expect(avatars(page?.collectors)).toEqual(expected);
  });
});

// Decision (hq:creator_studio_who_24n2, revised): the collector is the collection's owner, and a contributor's add to
// a shared public collection counts for that owner. Do not go back to owner-added items only (it hid every
// contributor add) or to naming the contributor (it named someone who does not own the collection).
describe('Creator Studio "Who collected" in a shared collection', () => {
  const SHARED = 9500;
  const HIDDEN_SHARED = 9501;
  const FEATURED = 9502;
  const SHARED_OWNER = 120;
  const CONTRIBUTOR = 130;
  const HIDDEN_OWNER = 140;
  const SYSTEM = -1;
  const BY_CONTRIBUTOR = 970;
  const BY_OWNER = 971;
  const IN_HIDDEN = 972;
  const BY_CREATOR = 973;
  const FEATURED_IMAGE = 974;
  const page = (image: number) => getCollectors(holder.db as never, OWNER, 'image', image, null);
  const rows = (p: Awaited<ReturnType<typeof page>>) =>
    p?.collectors.map((c) => [c.userId, c.collections, c.named]);

  beforeAll(async () => {
    await holder.db.exec(`
      INSERT INTO "User" (id, username, settings) VALUES
        (${SHARED_OWNER}, 'shared-owner', '{}'),
        (${CONTRIBUTOR}, 'contributor', '{}'),
        (${HIDDEN_OWNER}, 'hidden-owner', '{"hideFromReactionLists": true}'),
        (${SYSTEM}, 'civitai', '{}');
      INSERT INTO "Image" (id, "userId") VALUES
        (${BY_CONTRIBUTOR}, ${OWNER}), (${BY_OWNER}, ${OWNER}), (${IN_HIDDEN}, ${OWNER}), (${BY_CREATOR}, ${OWNER}),
        (${FEATURED_IMAGE}, ${OWNER});
      INSERT INTO "Collection" (id, "userId", read, availability, mode, name) VALUES
        (${SHARED}, ${SHARED_OWNER}, 'Public', 'Public', NULL, 'The Comedy Club'),
        (${HIDDEN_SHARED}, ${HIDDEN_OWNER}, 'Public', 'Public', NULL, 'Secret Club'),
        (${FEATURED}, ${SYSTEM}, 'Public', 'Public', NULL, 'Featured Images');
      INSERT INTO "CollectionItem" ("collectionId", "imageId", status, "addedById") VALUES
        (${SHARED}, ${BY_CONTRIBUTOR}, 'ACCEPTED', ${CONTRIBUTOR}),
        (${SHARED}, ${BY_OWNER}, 'ACCEPTED', ${SHARED_OWNER}),
        (${HIDDEN_SHARED}, ${IN_HIDDEN}, 'ACCEPTED', ${CONTRIBUTOR}),
        (${SHARED}, ${BY_CREATOR}, 'ACCEPTED', ${OWNER}),
        (${FEATURED}, ${FEATURED_IMAGE}, 'ACCEPTED', ${CONTRIBUTOR});
    `);
  });

  it("a contributor's add is listed under the collection's owner, naming the collection", async () => {
    const p = await page(BY_CONTRIBUTOR);
    expect(rows(p)).toEqual([[SHARED_OWNER, 1, [{ id: SHARED, name: 'The Comedy Club' }]]]);
    expect(p?.total).toBe(1);
  });

  it("the collection owner's own add is listed under the owner", async () => {
    const p = await page(BY_OWNER);
    expect(rows(p)).toEqual([[SHARED_OWNER, 1, [{ id: SHARED, name: 'The Comedy Club' }]]]);
  });

  it('a site collection such as Featured is listed under the system user', async () => {
    const p = await page(FEATURED_IMAGE);
    expect(rows(p)).toEqual([[SYSTEM, 1, [{ id: FEATURED, name: 'Featured Images' }]]]);
  });

  it('an owner hidden from reaction lists is absent from the list, still in the total', async () => {
    const p = await page(IN_HIDDEN);
    expect(p?.collectors).toEqual([]);
    expect(p?.total).toBe(1);
  });

  it('an owner the metrics do not count is absent from the list and the total', async () => {
    notCounted.ids = [SHARED_OWNER];
    try {
      const p = await page(BY_CONTRIBUTOR);
      expect(p?.collectors).toEqual([]);
      expect(p?.total).toBe(0);
    } finally {
      notCounted.ids = [];
    }
  });

  it("the creator's own add to someone else's shared collection lists nobody", async () => {
    const p = await page(BY_CREATOR);
    expect(p?.collectors).toEqual([]);
    expect(p?.total).toBe(0);
  });
});

describe('Creator Studio "Who collected" leaves out collectors the metrics do not count', () => {
  const NC_IMAGE = 960;
  const COUNTED = 110;
  const NOT_COUNTED = 210;
  let nextCollection = 9300;
  const collectedBy = async (image: number, users: number[]) => {
    const values = users.map((u) => ({ u, c: nextCollection++ }));
    await holder.db.exec(`
      INSERT INTO "User" (id, username) VALUES ${users.map((u) => `(${u}, 'u${u}')`).join(', ')}
        ON CONFLICT (id) DO NOTHING;
      INSERT INTO "Collection" VALUES
        ${values.map(({ u, c }) => `(${c}, ${u}, 'Public', 'Public', NULL)`).join(', ')};
      INSERT INTO "CollectionItem" ("collectionId", "imageId", status, "addedById") VALUES
        ${values.map(({ u, c }) => `(${c}, ${image}, 'ACCEPTED', ${u})`).join(', ')};
    `);
  };
  const page = (image: number) => getCollectors(holder.db as never, OWNER, 'image', image, null);

  beforeAll(async () => {
    await holder.db.exec(`INSERT INTO "Image" (id, "userId") VALUES (${NC_IMAGE}, ${OWNER});`);
    await collectedBy(NC_IMAGE, [COUNTED, NOT_COUNTED]);
  });

  afterEach(() => {
    notCounted.ids = [];
  });

  it('absent from the list and the total; a counted collector stays', async () => {
    notCounted.ids = [NOT_COUNTED];
    const p = await page(NC_IMAGE);
    expect(p?.collectors.map((c) => c.userId)).toEqual([COUNTED]);
    expect(p?.total).toBe(1);
  });

  it('still fills a page when the newest collectors are not counted', async () => {
    const image = 961;
    const newest = [6001, 6002, 6003];
    const counted = Array.from({ length: REACTORS_PAGE_SIZE }, (_, i) => 4000 + i);
    await holder.db.exec(`INSERT INTO "Image" (id, "userId") VALUES (${image}, ${OWNER});`);
    await collectedBy(image, [...counted, ...newest]);
    notCounted.ids = newest;
    const p = await page(image);
    expect(p?.collectors).toHaveLength(REACTORS_PAGE_SIZE);
    expect(p?.collectors.map((c) => c.userId)).not.toContain(6001);
    expect(p?.total).toBe(REACTORS_PAGE_SIZE);
    expect(p?.next).toBeNull();
  });

  it('lists and counts everyone when the set is empty', async () => {
    const p = await page(NC_IMAGE);
    expect(p?.collectors.map((c) => c.userId)).toEqual([NOT_COUNTED, COUNTED]);
    expect(p?.total).toBe(2);
  });
});

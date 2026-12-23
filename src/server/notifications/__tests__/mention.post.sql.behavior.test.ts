import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MENTION_CAP,
  mentionNotifications,
  postMentionsSql,
} from '~/server/notifications/mention.notifications';

/**
 * Who a post-description @mention notifies. Only a live, public, rated post tells anyone; the
 * recipient must be able to open it, which on a model restricted to its owner means only the owner.
 */
const AUTHOR = 1;
const MODEL_OWNER = 9;
const LAST_SENT = new Date(Date.now() - 60 * 60_000).toISOString();
const AFTER = `now() - interval '1 minute'`;
const BEFORE = `now() - interval '2 hours'`;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    SET TimeZone = 'UTC';
    CREATE TABLE "User" (
      id int PRIMARY KEY, username text, "bannedAt" timestamp(3), "deletedAt" timestamp(3),
      muted boolean NOT NULL DEFAULT false, "browsingLevel" int NOT NULL DEFAULT 1
    );
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL, title text, detail text,
      "modelVersionId" int, "publishedAt" timestamp(3), "updatedAt" timestamp(3),
      "tosViolation" boolean NOT NULL DEFAULT false, unlisted boolean NOT NULL DEFAULT false,
      availability text NOT NULL DEFAULT 'Public', "nsfwLevel" int NOT NULL DEFAULT 1
    );
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL, poi boolean NOT NULL DEFAULT false);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
    CREATE TABLE "EntityModeration" (
      "entityType" text, "entityId" int, status text, "updatedAt" timestamp(3),
      "triggeredLabels" text[] NOT NULL DEFAULT '{}', result jsonb
    );
    CREATE TABLE "TextScanHold" (
      "entityType" text, "entityId" int, label text, status text, "textHash" text, meta jsonb
    );
    CREATE TABLE "UserEngagement" ("userId" int, "targetUserId" int, type text);
    CREATE TABLE "UserNotificationSettings" ("userId" int, type text);
  `);
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec(`
    TRUNCATE "User", "Post", "Model", "ModelVersion", "EntityModeration", "TextScanHold",
      "UserEngagement", "UserNotificationSettings";
    INSERT INTO "User" (id, username) SELECT g, 'u' || g FROM generate_series(1, ${
      MENTION_CAP + 20
    }) g;
  `);
});

/** Ids `from` to `to`, both included. */
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const mention = (id: number) =>
  `<span data-type="mention" data-id="mention:${id}" data-label="u${id}">@u${id}</span>`;

/** The post's text-scan verdict. */
const verdict = (postId: number, status = 'Succeeded', labels = '{}', ago = '10 minutes') =>
  db.exec(
    `INSERT INTO "EntityModeration" ("entityType", "entityId", status, "updatedAt", "triggeredLabels", result)
     VALUES ('Post', ${postId}, '${status}', now() - interval '${ago}', '${labels}', '{"textHash":"t1"}')`
  );

/** A live public post by AUTHOR, published just after LAST_SENT and scanned, naming `ids`. */
const post = async (ids: number[], set: Record<string, string> = {}, scanned = true) => {
  if (scanned) await verdict(Number(set.id ?? 1));
  const cols: Record<string, string> = {
    id: '1',
    '"userId"': String(AUTHOR),
    title: `'Hello'`,
    detail: `'<p>${ids.map(mention).join(' ')}</p>'`,
    '"publishedAt"': AFTER,
    '"updatedAt"': AFTER,
    ...set,
  };
  return db.exec(
    `INSERT INTO "Post" (${Object.keys(cols).join(', ')}) VALUES (${Object.values(cols).join(
      ', '
    )})`
  );
};

const recipients = async () => {
  const { rows } = await db.query<{ ownerId: number }>(postMentionsSql(LAST_SENT));
  return rows.map((r) => r.ownerId).sort((a, b) => a - b);
};

describe('post @mentions', () => {
  it('a newly published post notifies each person it names, once', async () => {
    await post([2, 3, 2]);
    const { rows } = await db.query<{
      ownerId: number;
      actorId: number;
      details: Record<string, unknown>;
    }>(postMentionsSql(LAST_SENT));
    expect(rows.map((r) => r.ownerId).sort((a, b) => a - b)).toEqual([2, 3]);
    expect(rows[0].actorId).toBe(AUTHOR);
    expect(rows[0].details).toMatchObject({
      mentionedIn: 'post',
      postId: 1,
      postTitle: 'Hello',
      username: 'u1',
    });
  });

  it.each([
    ['a draft', { '"publishedAt"': 'NULL' }],
    ['a post scheduled for later', { '"publishedAt"': `now() + interval '1 day'` }],
    ['an unlisted post', { unlisted: 'true' }],
    ['a Private post', { availability: `'Private'` }],
    ['a post removed for a violation', { '"tosViolation"': 'true' }],
    ['a post not yet rated', { '"nsfwLevel"': '0' }],
  ])('%s notifies nobody', async (_, set) => {
    await post([2], set);
    expect(await recipients()).toEqual([]);
  });

  it('waits for the text scan: none yet, or one still pending, notifies nobody', async () => {
    await post([2], {}, false);
    expect(await recipients()).toEqual([]);
    await verdict(1, 'Pending');
    expect(await recipients()).toEqual([]);
  });

  it('a verdict only counts once it has settled', async () => {
    await post([2], {}, false);
    await verdict(1, 'Succeeded', '{}', '10 seconds');
    expect(await recipients()).toEqual([]);
  });

  it('a csam verdict whose hold is not written yet notifies nobody', async () => {
    await post([2], {}, false);
    await verdict(1, 'Succeeded', '{csam}');
    expect(await recipients()).toEqual([]);
  });

  it('a csam verdict a moderator dismissed for this text no longer holds it back', async () => {
    await post([2], {}, false);
    await verdict(1, 'Succeeded', '{csam}');
    await db.exec(`INSERT INTO "TextScanHold" VALUES ('Post', 1, 'csam', 'Dismissed', 't1', '{}')`);
    expect(await recipients()).toEqual([2]);
  });

  it.each(['Pending', 'Confirmed'])(
    'a %s csam hold on the post notifies nobody',
    async (status) => {
      await db.exec(
        `INSERT INTO "TextScanHold" VALUES ('Post', 1, 'csam', '${status}', 't1', '{}')`
      );
      await post([2]);
      expect(await recipients()).toEqual([]);
    }
  );

  it('a dismissed csam hold, or a hold on another label, does not hold it back', async () => {
    await db.exec(`
      INSERT INTO "TextScanHold" VALUES
        ('Post', 1, 'csam', 'Dismissed', 't1', '{}'), ('Post', 1, 'nsfw', 'Pending', 't1', '{}');
    `);
    await post([2]);
    expect(await recipients()).toEqual([2]);
  });

  it('an author who is banned or muted notifies nobody', async () => {
    await db.exec(`UPDATE "User" SET "bannedAt" = now() WHERE id = ${AUTHOR}`);
    await post([2]);
    expect(await recipients()).toEqual([]);
    await db.exec(`UPDATE "User" SET "bannedAt" = NULL, muted = true WHERE id = ${AUTHOR}`);
    expect(await recipients()).toEqual([]);
  });

  it('skips banned and deleted recipients, and the author naming themself', async () => {
    await db.exec(`UPDATE "User" SET "bannedAt" = now() WHERE id = 2`);
    await db.exec(`UPDATE "User" SET "deletedAt" = now() WHERE id = 3`);
    await post([AUTHOR, 2, 3, 4]);
    expect(await recipients()).toEqual([4]);
  });

  it('skips a block either way, and anyone who turned mention notifications off', async () => {
    await db.exec(`
      INSERT INTO "UserEngagement" VALUES (2, ${AUTHOR}, 'Block'), (${AUTHOR}, 3, 'Block');
      INSERT INTO "UserNotificationSettings" VALUES (4, 'new-mention');
    `);
    await post([2, 3, 4, 5]);
    expect(await recipients()).toEqual([5]);
  });

  it('skips a recipient who hid the author, but not one the author hid', async () => {
    await db.exec(`
      INSERT INTO "UserEngagement" VALUES (2, ${AUTHOR}, 'Hide'), (${AUTHOR}, 3, 'Hide');
    `);
    await post([2, 3]);
    expect(await recipients()).toEqual([3]);
  });

  it('only tells a recipient whose browsing level can open the post', async () => {
    await db.exec(`UPDATE "User" SET "browsingLevel" = 31 WHERE id = 3`);
    await post([2, 3], { '"nsfwLevel"': '16' });
    expect(await recipients()).toEqual([3]);
  });

  // The post-feed rule from civitai/civitai#10850 (`poiModelVisibleSql`).
  it('on a model only its owner may see, tells the owner and no one else', async () => {
    await db.exec(`
      INSERT INTO "Model" VALUES (1, ${MODEL_OWNER}, true);
      INSERT INTO "ModelVersion" VALUES (10, 1);
    `);
    await post([2, MODEL_OWNER], { '"modelVersionId"': '10' });
    expect(await recipients()).toEqual([MODEL_OWNER]);
  });

  it('on an ordinary model, tells everyone named', async () => {
    await db.exec(`
      INSERT INTO "Model" VALUES (1, ${MODEL_OWNER}, false);
      INSERT INTO "ModelVersion" VALUES (10, 1);
    `);
    await post([2, MODEL_OWNER], { '"modelVersionId"': '10' });
    expect(await recipients()).toEqual([2, MODEL_OWNER]);
  });

  it('a post untouched since the last run is not re-read', async () => {
    await post([2], { '"publishedAt"': BEFORE, '"updatedAt"': BEFORE });
    expect(await recipients()).toEqual([]);
  });

  it('an edit re-reads a post published within the window', async () => {
    await post([2], { '"publishedAt"': `now() - interval '20 days'` });
    expect(await recipients()).toEqual([2]);
  });

  it('an edit to a post published before the window notifies nobody', async () => {
    await post([2], { '"publishedAt"': `now() - interval '40 days'` });
    expect(await recipients()).toEqual([]);
  });

  it('tells all 13 people named', async () => {
    const named = range(2, 14);
    await post(named);
    expect(await recipients()).toEqual(named);
  });

  it(`notifies at most the first ${MENTION_CAP} people named, in document order`, async () => {
    const named = range(4, MENTION_CAP + 5).reverse();
    await post([named[0], ...named]);
    expect(await recipients()).toEqual(range(6, MENTION_CAP + 5));
  });

  it('names that cannot be told do not use up the cap', async () => {
    await db.exec(`UPDATE "User" SET "bannedAt" = now() WHERE id = 2`);
    const eligible = range(3, MENTION_CAP + 3);
    await post([AUTHOR, 2, ...eligible]);
    expect(await recipients()).toEqual(range(3, MENTION_CAP + 2));
  });
});

describe('post @mention message', () => {
  type Def = {
    prepareMessage: (n: { details: Record<string, unknown> }) => { message: string; url: string };
    prepareQuery: (args: { lastSent: string }) => string;
  };
  const def = (mentionNotifications as unknown as Record<string, Def>)['new-mention'];

  it('names the post when it has a title, and links to it', () => {
    expect(
      def.prepareMessage({
        details: { mentionedIn: 'post', postId: 7, postTitle: 'Hi', username: 'bob' },
      })
    ).toEqual({ message: 'bob mentioned you in the post "Hi"', url: '/posts/7' });
    expect(
      def.prepareMessage({
        details: { mentionedIn: 'post', postId: 7, postTitle: null, username: 'bob' },
      })
    ).toEqual({ message: 'bob mentioned you in a post', url: '/posts/7' });
  });
});

// The key is built in the outer SELECT: run it over the post branch alone.
describe('post @mention key', () => {
  it('is per post, so an edit only reaches people not told yet', async () => {
    const def = (
      mentionNotifications as unknown as Record<
        string,
        { prepareQuery: (a: { lastSent: string }) => string }
      >
    )['new-mention'];
    const sql = def.prepareQuery({ lastSent: LAST_SENT });
    const outer = sql.slice(sql.lastIndexOf('      )\n      SELECT'));
    await post([2, 3]);
    await post([2], { id: '2' });
    const { rows } = await db.query<{ key: string; userId: number }>(
      `WITH new_mentions AS (${postMentionsSql(LAST_SENT)}\n${outer}`
    );
    expect(rows.map((r) => `${r.key}|${r.userId}`).sort()).toEqual([
      'new-mention:user:post:1|2',
      'new-mention:user:post:1|3',
      'new-mention:user:post:2|2',
    ]);
  });
});

// If you are about to change the trigger expression or the publishedAt/detail filters: the planner
// only uses the hand-applied index when both match it verbatim, and otherwise every run scans all posts.
describe('post @mention scan stays on its index', () => {
  it('uses the expression and predicate of "Post_mention_scan_idx"', () => {
    const migration = readFileSync(
      'packages/civitai-db-schema/prisma/migrations/20261129130000_post_mention_scan_idx/migration.sql',
      'utf8'
    );
    const [, expression, predicate] =
      /ON "Post" \((GREATEST\(.*\))\)\s+WHERE (.*);/.exec(migration) ?? [];
    const sql = postMentionsSql(LAST_SENT);
    expect(sql).toContain(expression.replace(/"(\w+)"/g, 'p."$1"'));
    for (const clause of predicate.split(' AND ')) {
      expect(sql).toContain(clause.replace(/^"(\w+)"/, 'p."$1"').replace(/^detail/, 'p.detail'));
    }
  });
});

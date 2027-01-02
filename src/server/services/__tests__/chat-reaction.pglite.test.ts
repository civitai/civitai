import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import allEmoji from '~/shared/constants/all-emoji.json';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';

/** Reacting to a chat message, against the committed migration. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const MIGRATION = readFileSync(
  'packages/civitai-db-schema/prisma/migrations/20280203120000_chat_message_reaction/migration.sql',
  'utf8'
);

const ME = 990100001;
const AUTHOR = 990100002;
const LEFT = 990100003;
const STRANGER = 990100004;
const INVITED = 990100005;

const MESSAGE = 1;
const DELETED = 2;
const SYSTEM = 3;
const CLEARED = 4;

const OWNED = 7;
const UNOWNED = 8;
const TAKEN_DOWN = 9;
const ORNAMENT = 10;

const { setChatReaction, getChatReactions, isSingleEmoji, MAX_CHAT_REACTIONS_PER_MESSAGE } =
  await import('~/server/services/chat-reaction.service');

let pg: PGlite;
let signals: { url: string; body: Record<string, unknown> }[];
let blocks: { userId: number; targetUserId: number }[];
let muted: boolean;

beforeAll(async () => {
  pg = await PGlite.create();
  await pg.exec(`
    CREATE TABLE "ChatMessage" (
      id int PRIMARY KEY, "chatId" int NOT NULL, "userId" int NOT NULL,
      "createdAt" timestamp(3) NOT NULL, "deletedAt" timestamp(3)
    );
    CREATE TABLE "ChatMember" (
      "chatId" int NOT NULL, "userId" int NOT NULL, status text NOT NULL, "clearedAt" timestamp(3)
    );
    CREATE TYPE "UserEngagementType" AS ENUM ('Follow', 'Hide', 'Block');
    CREATE TABLE "User" (id int PRIMARY KEY, username text);
    CREATE TABLE "UserEngagement" (
      "userId" int NOT NULL, "targetUserId" int NOT NULL, type "UserEngagementType" NOT NULL
    );
  `);
  await pg.exec(MIGRATION);
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  signals = [];
  blocks = [];
  muted = false;
  setEnv({ SIGNALS_ENDPOINT: 'https://signals.test' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      signals.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(null, { status: 200 });
    })
  );
  await pg.exec(`
    TRUNCATE "ChatMessage", "ChatMember", "ChatMessageReaction";
    INSERT INTO "ChatMember" VALUES
      (5, ${ME}, 'Joined', '2026-01-02'), (5, ${AUTHOR}, 'Joined', NULL), (5, ${LEFT}, 'Left', NULL),
      (5, ${INVITED}, 'Invited', NULL);
    INSERT INTO "ChatMessage" VALUES
      (${MESSAGE}, 5, ${AUTHOR}, '2026-01-10', NULL),
      (${DELETED}, 5, ${AUTHOR}, '2026-01-10', '2026-01-11'),
      (${SYSTEM}, 5, -1, '2026-01-10', NULL),
      (${CLEARED}, 5, ${AUTHOR}, '2026-01-01', NULL);
  `);

  const raw = pgliteRaw(pg);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbWrite.user.findUnique.mockImplementation((async () => ({
    muted,
    bannedAt: null,
  })) as never);
  dbMock.dbWrite.userEngagement.findFirst.mockImplementation(
    (async ({ where }: { where: { userId: number; targetUserId: number } }) =>
      blocks.find((b) => b.userId === where.userId && b.targetUserId === where.targetUserId) ??
      null) as never
  );

  const stickers = [OWNED, TAKEN_DOWN, ORNAMENT].map((id) => ({
    id,
    name: `s${id}`,
    type: 'Sticker',
    data: {
      slug: `s${id}`,
      url: `u${id}`,
      ...(id === ORNAMENT ? { event: TREE_FARM_2026_EVENT, ornament: true } : {}),
    },
    createdById: AUTHOR,
    flags: 0,
  }));
  const owned = stickers.map((s) => ({ userId: ME, cosmeticId: s.id, cosmetic: { data: s.data } }));
  const byId = (async ({ where }: { where: { id: { in: number[] } } }) =>
    stickers.filter((s) => where.id.in.includes(s.id))) as never;
  for (const db of [dbMock.dbRead, dbMock.dbWrite]) {
    db.userCosmetic.findMany.mockResolvedValue(owned as never);
    db.cosmetic.findMany.mockImplementation(byId);
    db.cosmeticShopItem.findMany.mockImplementation((async ({
      where,
    }: {
      where: { cosmeticId: { in: number[] } };
    }) =>
      where.cosmeticId.in
        .filter((id) => id === TAKEN_DOWN)
        .map((cosmeticId) => ({
          cosmeticId,
          addedById: AUTHOR,
          status: 'Archived',
          meta: { takedown: { reason: 'r', moderatorId: 1, at: '2026-01-01T00:00:00.000Z' } },
          rejectionReason: null,
          cosmetic: { createdById: AUTHOR },
        }))) as never);
  }
});

type Options = {
  userId?: number;
  messageId?: number;
  sessionMuted?: boolean;
  features?: Partial<{ chatReactions: boolean; stickers: boolean }>;
};
const set = (
  active: boolean,
  reaction: string,
  { userId = ME, messageId = MESSAGE, sessionMuted, features }: Options = {}
) =>
  setChatReaction({
    messageId,
    reaction,
    active,
    user: { id: userId, muted: sessionMuted },
    features: { chatReactions: true, stickers: true, ...features },
  });
const add = (reaction: string, options?: Options) => set(true, reaction, options);
const takeBack = (reaction: string, options?: Options) => set(false, reaction, options);

const shown = async (messageId = MESSAGE, before?: Date) =>
  (await getChatReactions({ messageIds: [messageId], before })).get(messageId) ?? [];
const rows = async () =>
  (
    await pg.query<{ reaction: string; removedAt: Date | null }>(
      `SELECT reaction, "removedAt" FROM "ChatMessageReaction" ORDER BY "createdAt"`
    )
  ).rows;

describe('adding a reaction', () => {
  it('stores it, shows it, and tells the chat once', async () => {
    await add('🔥');

    expect(await shown()).toEqual([{ userId: ME, reaction: '🔥' }]);
    expect(signals).toEqual([
      {
        url: 'https://signals.test/groups/chat:5/signals/chat:message-reaction',
        body: { chatId: 5, messageId: MESSAGE, userId: ME, reaction: '🔥', active: true },
      },
    ]);
  });

  it('is silent when it is already there', async () => {
    await add('🔥');
    await add('🔥');

    expect(await rows()).toHaveLength(1);
    expect(signals).toHaveLength(1);
  });

  it('tells the chat once when two adds race', async () => {
    await Promise.all([add('🔥'), add('🔥')]);

    expect(await rows()).toHaveLength(1);
    expect(signals).toHaveLength(1);
  });

  it('refuses anyone who cannot read the message as a member', async () => {
    for (const options of [
      { userId: STRANGER },
      { userId: LEFT },
      { userId: INVITED },
      { messageId: DELETED },
      { messageId: CLEARED },
      { messageId: 404 },
    ])
      await expect(add('🔥', options)).rejects.toThrow('No message found');
    await expect(add('🔥', { messageId: SYSTEM })).rejects.toThrow('cannot react to this message');
    expect(await rows()).toEqual([]);

    // Message CLEARED is hidden only from the member who cleared the chat.
    await add('🔥', { userId: AUTHOR, messageId: CLEARED });
    expect(await shown(CLEARED)).toHaveLength(1);
  });

  it('refuses a block in either direction', async () => {
    for (const block of [
      { userId: AUTHOR, targetUserId: ME },
      { userId: ME, targetUserId: AUTHOR },
    ]) {
      blocks = [block];
      await expect(add('🔥')).rejects.toThrow();
    }
    expect(await rows()).toEqual([]);

    blocks = [{ userId: STRANGER, targetUserId: ME }];
    await add('🔥');
    expect(await shown()).toHaveLength(1);
  });

  it.each(['🔥', '❤️', '👍🏽', '👨‍👩‍👧', '🇳🇱', '1️⃣'])('takes the emoji %s', async (emoji) => {
    await add(emoji);
    expect(await shown()).toEqual([{ userId: ME, reaction: emoji }]);
  });

  it.each(['a', '1', '🔥🔥', '🔥 ', '❤', 'Like', 'sticker:', 'sticker:7a', 'sticker:0'])(
    'refuses the text %s',
    async (text) => {
      await expect(add(text)).rejects.toThrow('not an emoji or a sticker');
    }
  );

  it('takes only stickers the user owns and may still show', async () => {
    for (const id of [UNOWNED, TAKEN_DOWN, ORNAMENT])
      await expect(add(`sticker:${id}`)).rejects.toThrow('cannot use that sticker');
    await expect(add(`sticker:${OWNED}`, { features: { stickers: false } })).rejects.toThrow();
    expect(await rows()).toEqual([]);

    await add(`sticker:${OWNED}`);
    expect(await shown()).toEqual([{ userId: ME, reaction: `sticker:${OWNED}` }]);
  });

  it('stores one spelling of a sticker', async () => {
    await add(`sticker:${OWNED}`);
    await add(`sticker:00${OWNED}`);
    expect((await rows()).map((r) => r.reaction)).toEqual([`sticker:${OWNED}`]);

    await takeBack(`sticker:0${OWNED}`);
    expect(await shown()).toEqual([]);
  });

  it('stops at the cap, which taking one back frees', async () => {
    const emoji = ['🔥', '🎉', '👍', '👎', '😂', '😮'];
    expect(emoji.length).toBe(MAX_CHAT_REACTIONS_PER_MESSAGE + 1);
    for (const e of emoji.slice(0, -1)) await add(e);
    await expect(add(emoji.at(-1)!)).rejects.toThrow('up to 5');

    await takeBack(emoji[0]);
    await add(emoji.at(-1)!);
    expect(await shown()).toHaveLength(MAX_CHAT_REACTIONS_PER_MESSAGE);
  });
});

describe('taking a reaction back', () => {
  it('hides it, keeps the row, tells the chat once, and lets it be added again', async () => {
    await add('🔥');
    await takeBack('🔥');
    await takeBack('🔥');

    expect(await shown()).toEqual([]);
    expect(await rows()).toEqual([{ reaction: '🔥', removedAt: expect.any(Date) }]);
    expect(signals.map((s) => s.body.active)).toEqual([true, false]);

    await add('🔥');
    expect(await rows()).toEqual([{ reaction: '🔥', removedAt: null }]);
    // The chat group's signal is the only URL requested, however often this repeats.
    expect(new Set(signals.map((s) => s.url)).size).toBe(1);
  });

  it("leaves someone else's alone", async () => {
    await add('🔥');
    await takeBack('🔥', { userId: AUTHOR });
    expect(await shown()).toEqual([{ userId: ME, reaction: '🔥' }]);
  });

  it('works muted, blocked, out of the chat and with the flag off, where adding does not', async () => {
    const off = { features: { chatReactions: false } };
    const cases: [string, () => Promise<unknown> | void, Options][] = [
      ['stored mute', () => void (muted = true), {}],
      ['session mute', () => undefined, { sessionMuted: true }],
      ['block', () => void (blocks = [{ userId: AUTHOR, targetUserId: ME }]), {}],
      ['left', () => pg.exec(`UPDATE "ChatMember" SET status = 'Left' WHERE "userId" = ${ME}`), {}],
      ['flag off', () => undefined, off],
    ];
    for (const [name, change, options] of cases) {
      await pg.exec(`UPDATE "ChatMember" SET status = 'Joined' WHERE "userId" = ${ME}`);
      muted = false;
      blocks = [];
      await add('🔥');
      await change();

      await expect(add('🎉', options), name).rejects.toThrow();
      await takeBack('🔥', options);
      expect(await shown(), name).toEqual([]);
    }
  });
});

describe('reading reactions', () => {
  it('ends where the window of someone who left does', async () => {
    await add('🔥');
    await pg.exec(`UPDATE "ChatMessageReaction" SET "createdAt" = '2026-02-01'`);

    expect(await shown(MESSAGE, new Date('2026-02-02T12:00:00Z'))).toHaveLength(1);
    expect(await shown(MESSAGE, new Date('2026-01-30T12:00:00Z'))).toEqual([]);
  });

  it('drops a sticker taken down after it was used', async () => {
    await pg.exec(`
      INSERT INTO "ChatMessageReaction" ("messageId", "userId", reaction) VALUES
        (${MESSAGE}, ${ME}, 'sticker:${TAKEN_DOWN}'), (${MESSAGE}, ${ME}, 'sticker:${OWNED}')
    `);
    expect(await shown()).toEqual([{ userId: ME, reaction: `sticker:${OWNED}` }]);
  });
});

describe('the picker', () => {
  it('offers only emoji the server takes, each once', () => {
    const chars = allEmoji.emoji.map(([char]) => char);
    expect(chars.length).toBeGreaterThan(1900);
    expect(chars.filter((char) => !isSingleEmoji(char))).toEqual([]);
    expect(new Set(chars).size).toBe(chars.length);
  });
});

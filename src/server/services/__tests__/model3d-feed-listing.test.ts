import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { peopleBrowsingTagIds } from '@civitai/shared';
import { NsfwLevel } from '~/server/common/enums';
import { DEFAULT_BROWSING_SETTINGS_ADDONS } from '~/shared/constants/browsing-settings-addons';
import { REDIS_KEYS } from '~/server/redis/client';
import { getModel3DsInfinite } from '~/server/services/model3d.service';
import type { SessionUser } from '~/types/session';

/**
 * Which published 3D models the feed's `where` lets through, run against real rows. The browsing
 * settings addons are the defaults (poi hidden at every level, minor once the level reaches R) plus
 * one entry scoped to a single surface, as the system store may hold. Ids are invented.
 * OWNER_ONLY_LISTING_AVAILABILITY is spliced into SQL text (getModelsRaw, the semantic 3D rule), so it
 * must stay a code constant and never be derived from a request.
 */
const SCOPED_TAG_ID = 777;
const BLOCKED_TAG_ID = 888;
const ADDONS = [
  ...DEFAULT_BROWSING_SETTINGS_ADDONS,
  {
    type: 'some',
    nsfwLevels: [NsfwLevel.PG, NsfwLevel.PG13, NsfwLevel.R, NsfwLevel.X, NsfwLevel.XXX],
    scope: 'newCreators',
    excludedTagIds: [SCOPED_TAG_ID],
  },
];
const SCHEMA = `
  CREATE TYPE "Model3DStatus" AS ENUM ('Draft', 'Published', 'Unpublished');
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
  CREATE TABLE "User" (id int PRIMARY KEY, username text, "bannedAt" timestamp(3), "deletedAt" timestamp(3));
  INSERT INTO "User" VALUES (1, 'maker', NULL, NULL), (2, 'banned', now(), NULL),
    (3, 'gone', NULL, now()), (4, 'other', NULL, NULL);
  CREATE TABLE "Model3D" (
    id int PRIMARY KEY, "userId" int NOT NULL REFERENCES "User"(id),
    status "Model3DStatus" NOT NULL DEFAULT 'Published', "deletedAt" timestamp(3),
    "nsfwLevel" int NOT NULL DEFAULT 1, "tosViolation" boolean NOT NULL DEFAULT false,
    unlisted boolean NOT NULL DEFAULT false, minor boolean NOT NULL DEFAULT false,
    poi boolean NOT NULL DEFAULT false, availability "Availability" NOT NULL DEFAULT 'Public'
  );
  INSERT INTO "Model3D" (id, "userId", unlisted, availability, "tosViolation", poi, minor) VALUES
    (1, 1, false, 'Public', false, false, false),
    (2, 1, true, 'Public', false, false, false),
    (3, 1, false, 'Private', false, false, false),
    (4, 1, false, 'Public', true, false, false),
    (5, 2, false, 'Public', false, false, false),
    (6, 3, false, 'Public', false, false, false),
    (7, 1, false, 'Public', false, true, false),
    (8, 1, false, 'Public', false, false, true),
    (9, 4, false, 'Unsearchable', false, false, false),
    (10, 4, false, 'EarlyAccess', false, false, false),
    (11, 4, false, 'Public', false, false, false);
  CREATE TABLE "TagsOnModel3D" ("model3dId" int NOT NULL, "tagId" int NOT NULL);
  INSERT INTO "TagsOnModel3D" VALUES (11, ${peopleBrowsingTagIds[0]}), (9, 1), (10, ${SCOPED_TAG_ID}),
    (1, ${BLOCKED_TAG_ID});
`;

const owner = { id: 1, username: 'maker', isModerator: false } as SessionUser;
const stranger = { id: 4, username: 'other', isModerator: false } as SessionUser;
const moderator = { id: 99, username: 'mod', isModerator: true } as SessionUser;
const SFW = NsfwLevel.PG | NsfwLevel.PG13;
const WITH_R = SFW | NsfwLevel.R;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  redisMock.sysRedis.get.mockResolvedValue(JSON.stringify(ADDONS));
  redisMock.redis.get.mockImplementation((async (key: string) =>
    key === REDIS_KEYS.SYSTEM.BLOCKED_BROWSING_TAGS
      ? JSON.stringify([{ id: BLOCKED_TAG_ID, name: 'blocked' }])
      : null) as never);
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(() => {
  dbMock.dbRead.model3D.findMany.mockReset();
  dbMock.dbRead.model3D.findMany.mockResolvedValue([]);
});

type Input = Parameters<typeof getModel3DsInfinite>[0];

async function listed(input: Partial<Input>) {
  await getModel3DsInfinite({ limit: 50, browsingLevel: SFW, ...input } as Input);
  const { where } = dbMock.dbRead.model3D.findMany.mock.calls[0][0];
  const rows = await h.prisma.model3D.findMany({ where, select: { id: true } });
  return rows.map((r) => r.id).sort((a, b) => a - b);
}

// The policy is the models feed's listing (getModelsRaw) plus the 3D rule in semantic-model3d-eligibility.ts.
describe('3D models feed listing', () => {
  it.each([
    ['unlisted', 2],
    ['private availability', 3],
    ['ToS violation', 4],
    ['banned owner', 5],
    ['deleted owner', 6],
  ])('hides a model with %s from a signed-out viewer', async (_, id) => {
    expect(await listed({})).not.toContain(id);
  });

  it('lists what the models feed lists to a signed-out viewer at SFW levels', async () => {
    // Unsearchable and EarlyAccess stay listed, as on the models feed; minor is not disabled
    // below R by the default addons.
    expect(await listed({})).toEqual([1, 8, 9, 10]);
  });

  it("hides a model carrying an addon's excluded tag from others, not on its owner's listing", async () => {
    expect(await listed({})).not.toContain(11);
    dbMock.dbRead.model3D.findMany.mockClear();
    expect(await listed({ userId: stranger.id, user: stranger })).toEqual([9, 10, 11]);
  });

  it('leaves out an addon entry scoped to another surface', async () => {
    expect(await listed({})).toContain(10);
  });

  it('hides minor once the served level carries the addon that disables it', async () => {
    expect(await listed({ browsingLevel: WITH_R })).toEqual([1, 9, 10]);
  });

  it('hides the same models from a signed-in stranger', async () => {
    expect(await listed({ user: stranger })).toEqual([1, 8, 9, 10]);
  });

  it('shows the owner all their own models on their own listing', async () => {
    expect(await listed({ userId: owner.id, user: owner, browsingLevel: WITH_R })).toEqual([
      1, 2, 3, 4, 7, 8,
    ]);
    dbMock.dbRead.model3D.findMany.mockClear();
    expect(await listed({ username: owner.username, user: owner, browsingLevel: WITH_R })).toEqual([
      1, 2, 3, 4, 7, 8,
    ]);
  });

  it("keeps the owner's own poi and minor models on the main feed", async () => {
    expect(await listed({ user: owner, browsingLevel: WITH_R })).toEqual([1, 7, 8, 9, 10]);
  });

  it('shows a moderator every published model', async () => {
    expect(await listed({ user: moderator, asModerator: true, browsingLevel: WITH_R })).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
  });
  it('shows the owner their own models when their username differs only in case', async () => {
    // username is citext in the database; the fixture's column is plain text, so the case differs
    // on the session side here.
    const sameOwner = { ...owner, username: 'MAKER' };
    expect(await listed({ username: 'maker', user: sameOwner, browsingLevel: WITH_R })).toEqual([
      1, 2, 3, 4, 7, 8,
    ]);
  });

  it("strips a blocked tag from the caller's tag filter", async () => {
    const page = await getModel3DsInfinite({
      limit: 50,
      browsingLevel: SFW,
      tagIds: [BLOCKED_TAG_ID],
    } as Input);
    expect(page.items).toEqual([]);
    expect(dbMock.dbRead.model3D.findMany).not.toHaveBeenCalled();
    // Control: the rest of the filter still applies.
    expect(await listed({ tagIds: [BLOCKED_TAG_ID, 1] })).toEqual([9]);
  });
});

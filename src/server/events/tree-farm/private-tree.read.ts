import { Prisma } from '@prisma/client';
import { dbRead, dbWrite } from '~/server/db/client';
import { servableProfilePictureSql } from '~/server/services/profile-picture.sql';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { TREE_CAPACITY, TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import { getMyTreeFarmRanks, getOwnedOrnaments, getShowcaseOrnaments } from './boards.service';
import { liveLineTopic, treeImagePasses } from './line.service';
import { ornamentOnImageSql } from './ornament-row';
import { PRIVATE_STATUSES, PRIVATE_TREE_MEMBER_CAP } from './private-tree.service';
import { profileTreeIdSql, profileTreeOnSql } from './profile-tree';
import { shipsAt } from './tree-farm.service';
import { getLoadInMs } from './tuning';

// A module of its own: line.service imports private-tree.service (the refund pass), so the read that
// needs treeImagePasses can't live there.

type PrivateTreeRow = {
  id: number;
  status: string;
  imageId: number;
  postId: number;
  sponsorId: number;
  inviteCode: string;
  createdAt: Date;
  fullAt: Date | null;
  url: string;
  width: number | null;
  height: number | null;
  nsfwLevel: number;
  type: string;
  ornaments: number;
};

const privateTreeSelect = Prisma.sql`
  SELECT t.id, t.status, t."imageId", t."postId", t."sponsorId", t."inviteCode", t."createdAt",
    t."fullAt", i.url, i.width, i.height, i."nsfwLevel", i.type::text AS type,
    (SELECT COUNT(*)::int FROM "Placement" p
     WHERE ${ornamentOnImageSql(Prisma.raw('t."imageId"'))}) AS ornaments
  FROM "EventTree" t JOIN "Image" i ON i.id = t."imageId"
`;

async function membersOf(treeIds: number[]) {
  if (!treeIds.length) return new Map<number, number[]>();
  const rows = await dbWrite.$queryRaw<{ treeId: number; userId: number }[]>`
    SELECT "treeId", "userId" FROM "EventTreeMember"
    WHERE "treeId" = ANY(${treeIds}::int[]) AND "removedAt" IS NULL
    ORDER BY "joinedAt"
  `;
  const byTree = new Map<number, number[]>();
  for (const { treeId, userId } of rows)
    byTree.set(treeId, [...(byTree.get(treeId) ?? []), userId]);
  return byTree;
}

/**
 * The tree in the line's shape, so the line's card draws it; null once it has shipped or failed, or
 * while moderation has its image pulled.
 */
async function lineShape(row: PrivateTreeRow, loadInMs: number) {
  const open = row.status === 'private_open' || row.status === 'private_full';
  if (!open || !(await treeImagePasses(row.imageId))) return null;
  return {
    treeId: row.id,
    slot: 0,
    number: 0,
    imageId: row.imageId,
    postId: row.postId,
    ornaments: row.ornaments,
    status: row.status === 'private_full' ? ('full' as const) : ('line' as const),
    shipsAt: shipsAt(row.fullAt, loadInMs),
    image: {
      id: row.imageId,
      url: row.url,
      width: row.width,
      height: row.height,
      nsfwLevel: row.nsfwLevel,
      type: row.type,
    },
  };
}

/**
 * A shipped tree's image, for a link to it: null until its post is published (a step after the
 * ship) or while moderation has the image pulled.
 */
async function shippedImageId(row: PrivateTreeRow) {
  if (row.status !== 'shipped') return null;
  const [{ published }] = await dbWrite.$queryRaw<{ published: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM "Post" po WHERE po.id = ${row.postId}
      AND po."publishedAt" <= now() AND po.availability <> 'Private') AS published
  `;
  return published && (await treeImagePasses(row.imageId)) ? row.imageId : null;
}

/** The invite landing's read: whose tree it is, how full, and whether the viewer has joined. */
export async function getPrivateTree({ code, viewerId }: { code: string; viewerId: number }) {
  const [row] = await dbWrite.$queryRaw<PrivateTreeRow[]>`
    ${privateTreeSelect}
    WHERE t."inviteCode" = ${code} AND t.event = ${TREE_FARM_2026_EVENT} AND t.kind = 'private'
  `;
  if (!row) throw throwNotFoundError('That invite link is not valid');
  const memberIds = (await membersOf([row.id])).get(row.id) ?? [];
  return {
    status: row.status,
    sponsorId: row.sponsorId,
    ornaments: row.ornaments,
    capacity: TREE_CAPACITY,
    memberIds,
    memberCap: PRIVATE_TREE_MEMBER_CAP,
    isMember: memberIds.includes(viewerId),
    isSponsor: row.sponsorId === viewerId,
    tree: await lineShape(row, await getLoadInMs()),
    shippedImageId: await shippedImageId(row),
  };
}

/** Bounds the event page read; a player in more open trees sees the newest. */
const MY_PRIVATE_TREES_MAX = 24;

/** The open private trees the viewer planted or joined, newest first, for Your private trees. */
export async function getMyPrivateTrees({ viewerId }: { viewerId: number }) {
  const rows = await dbWrite.$queryRaw<PrivateTreeRow[]>`
    ${privateTreeSelect}
    JOIN "EventTreeMember" m ON m."treeId" = t.id AND m."userId" = ${viewerId} AND m."removedAt" IS NULL
    WHERE t.event = ${TREE_FARM_2026_EVENT} AND t.kind = 'private'
      AND t.status IN ('private_open', 'private_full')
    ORDER BY t."createdAt" DESC
    LIMIT ${MY_PRIVATE_TREES_MAX}
  `;
  const [members, loadInMs] = await Promise.all([membersOf(rows.map((r) => r.id)), getLoadInMs()]);
  const trees = await Promise.all(
    rows.map(async (row) => ({
      sponsorId: row.sponsorId,
      // Only the planter shares the link.
      inviteCode: row.sponsorId === viewerId ? row.inviteCode : null,
      createdAt: row.createdAt,
      memberIds: members.get(row.id) ?? [],
      memberCap: PRIVATE_TREE_MEMBER_CAP,
      tree: await lineShape(row, loadInMs),
    }))
  );
  // A tree whose image moderation has pulled is left out until it is back.
  return trees.flatMap(({ tree, ...rest }) => (tree ? [{ ...rest, tree }] : []));
}

/**
 * A player's profile tree, all their ornaments (showcase pick first) and their board counts, or
 * null when profileTreeOnSql fails or no tree is open or full. Counts are 0 off the roster.
 */
export async function getProfileTree(ownerId: number) {
  const [row] = await dbRead.$queryRaw<PrivateTreeRow[]>`
    ${privateTreeSelect}
    WHERE t.id = (${profileTreeIdSql(ownerId)}) AND ${profileTreeOnSql(ownerId)}
  `;
  if (!row) return null;
  const shelves = getOwnedOrnaments([ownerId]);
  const [tree, shelf, showcase, ranks, liveTopic] = await Promise.all([
    getLoadInMs().then((loadInMs) => lineShape(row, loadInMs)),
    shelves.then((s) => s.get(ownerId) ?? []),
    getShowcaseOrnaments([ownerId], shelves).then((s) => s.get(ownerId)),
    getMyTreeFarmRanks(ownerId),
    liveLineTopic(),
  ]);
  if (!tree) return null;
  return {
    tree,
    ornaments: showcase
      ? [showcase, ...shelf.filter((o) => o.cosmeticId !== showcase.cosmeticId)]
      : shelf,
    ornamentsHung: ranks.ornaments.count,
    treesHelpedShip: ranks.trees.count,
    liveTopic,
  };
}

type PrivateTreeInviteRow = {
  status: string;
  imageId: number;
  username: string | null;
  ornaments: number;
  members: number;
  pictureId: number | null;
};

/**
 * What an invite link's preview may show: the inviter's name and picture and how far along the tree
 * is. Read without a viewer or the private flag, so it carries nothing the link holder cannot already
 * learn from the person who sent it.
 */
export async function getPrivateTreeInviteCard(code: string) {
  const [row] = await dbRead.$queryRaw<PrivateTreeInviteRow[]>`
    SELECT t.status, t."imageId", u.username,
      (SELECT COUNT(*)::int FROM "Placement" p
       WHERE ${ornamentOnImageSql(Prisma.raw('t."imageId"'))}) AS ornaments,
      (SELECT COUNT(*)::int FROM "EventTreeMember" m
       WHERE m."treeId" = t.id AND m."removedAt" IS NULL) AS members,
      i.id AS "pictureId"
    FROM "EventTree" t
    -- A banned or muted inviter's name and picture are not shown to the public.
    JOIN "User" u ON u.id = t."sponsorId"
      AND u."deletedAt" IS NULL AND u."bannedAt" IS NULL AND NOT u.muted
    LEFT JOIN "Image" i ON i.id = u."profilePictureId"
      AND ${servableProfilePictureSql} AND NOT i."tosViolation"
    WHERE t."inviteCode" = ${code} AND t.event = ${TREE_FARM_2026_EVENT} AND t.kind = 'private'
  `;
  if (!row) return null;
  return {
    username: row.username,
    open: (PRIVATE_STATUSES as readonly string[]).includes(row.status),
    imageId: row.imageId,
    ornaments: row.ornaments,
    capacity: TREE_CAPACITY,
    members: row.members,
    memberCap: PRIVATE_TREE_MEMBER_CAP,
    pictureId: row.pictureId,
  };
}

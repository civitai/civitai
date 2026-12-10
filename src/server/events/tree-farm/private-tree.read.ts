import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { TREE_CAPACITY, TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import { treeImagePasses } from './line.service';
import { ornamentOnImageSql } from './ornament-row';
import { PRIVATE_TREE_MEMBER_CAP } from './private-tree.service';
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
  fullAt: Date | null;
  url: string;
  width: number | null;
  height: number | null;
  nsfwLevel: number;
  type: string;
  ornaments: number;
};

/**
 * The invite page's read. `tree` is in the line's shape so the line's card draws it, and is null once
 * the tree has shipped or failed, or while moderation has its image pulled.
 */
export async function getPrivateTree({ code, viewerId }: { code: string; viewerId: number }) {
  const [row] = await dbWrite.$queryRaw<PrivateTreeRow[]>`
    SELECT t.id, t.status, t."imageId", t."postId", t."sponsorId", t."fullAt",
      i.url, i.width, i.height, i."nsfwLevel", i.type::text AS type,
      (SELECT COUNT(*)::int FROM "Placement" p
       WHERE ${ornamentOnImageSql(Prisma.raw('t."imageId"'))}) AS ornaments
    FROM "EventTree" t JOIN "Image" i ON i.id = t."imageId"
    WHERE t."inviteCode" = ${code} AND t.event = ${TREE_FARM_2026_EVENT} AND t.kind = 'private'
  `;
  if (!row) throw throwNotFoundError('That invite link is not valid');
  const members = await dbWrite.$queryRaw<{ userId: number }[]>`
    SELECT "userId" FROM "EventTreeMember"
    WHERE "treeId" = ${row.id} AND "removedAt" IS NULL
    ORDER BY "joinedAt"
  `;
  const memberIds = members.map((m) => m.userId);
  const open = row.status === 'private_open' || row.status === 'private_full';
  const showTree = open && (await treeImagePasses(row.imageId));
  return {
    status: row.status,
    sponsorId: row.sponsorId,
    ornaments: row.ornaments,
    capacity: TREE_CAPACITY,
    memberIds,
    memberCap: PRIVATE_TREE_MEMBER_CAP,
    isMember: memberIds.includes(viewerId),
    isSponsor: row.sponsorId === viewerId,
    tree: showTree
      ? {
          treeId: row.id,
          slot: 0,
          number: 0,
          imageId: row.imageId,
          postId: row.postId,
          ornaments: row.ornaments,
          status: row.status === 'private_full' ? ('full' as const) : ('line' as const),
          shipsAt: shipsAt(row.fullAt, await getLoadInMs()),
          image: {
            id: row.imageId,
            url: row.url,
            width: row.width,
            height: row.height,
            nsfwLevel: row.nsfwLevel,
            type: row.type,
          },
        }
      : null,
  };
}

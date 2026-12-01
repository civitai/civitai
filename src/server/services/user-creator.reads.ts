import type { Prisma } from '@prisma/client';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { getUserCreatorRow, getUserStatRow } from '@civitai/db-queries/hot-reads';
import { constants } from '~/server/common/constants';
import { simpleCosmeticSelect } from '~/server/selectors/cosmetic.selector';
import { profileImageSelect } from '~/server/selectors/image.selector';
import { imageForViewer } from '~/shared/utils/image-blocked';
import {
  fallbackUserImage,
  servableProfilePicture,
  withoutHeldPicture,
} from '~/server/services/profile-picture.servable';
import { withSpan } from '~/server/utils/otel-helpers';
import { UserFlag } from '~/shared/constants/user-flags.constants';
import { Flags } from '~/shared/utils/flags';

/**
 * The read behind the creator card (`fetchUserCreator`): the user with its links, stats, rank,
 * equipped cosmetics and profile picture, and their published-model count, in the shape the Prisma
 * `user.findFirst` with `userCreatorSelect` returned. Taking the client lets
 * __tests__/hot-reads-2.kysely-parity.test.ts run the very code the service runs.
 */
export type UserCreatorWhere = { username?: string; id?: number };

const userCreatorSelect = {
  id: true,
  image: true,
  username: true,
  muted: true,
  bannedAt: true,
  deletedAt: true,
  createdAt: true,
  publicSettings: true,
  settings: true,
  excludeFromLeaderboards: true,
  links: {
    where: { user: { bannedAt: null } },
    select: {
      url: true,
      type: true,
    },
  },
  stats: {
    select: {
      downloadCountAllTime: true,
      thumbsUpCountAllTime: true,
      followerCountAllTime: true,
      reactionCountAllTime: true,
      uploadCountAllTime: true,
      generationCountAllTime: true,
    },
  },
  rank: {
    select: {
      leaderboardRank: true,
      leaderboardId: true,
      leaderboardTitle: true,
      leaderboardCosmetic: true,
    },
  },
  cosmetics: {
    where: { equippedAt: { not: null }, equippedToId: null },
    select: {
      data: true,
      cosmetic: {
        select: simpleCosmeticSelect,
      },
    },
  },
  profilePicture: {
    select: profileImageSelect,
  },
} satisfies Prisma.UserSelect;

export type UserCreatorUser = Prisma.UserGetPayload<{ select: typeof userCreatorSelect }> & {
  /** UserFlag.ExcludeFromEventPoints; moderator-only, masked like `excludeFromLeaderboards`. */
  excludeFromEventPoints: boolean;
  memorialized: boolean;
};
export type UserCreatorRead = { user: UserCreatorUser; modelCount: number } | null;

type CreatorRow = NonNullable<Awaited<ReturnType<typeof getUserCreatorRow>>>;

/** The picture fields `fallbackUserImage` compares a row's `User.image` against. */
export const fallbackPictureOf = (
  row: Pick<
    CreatorRow,
    | 'profilePictureUrl'
    | 'profilePictureNeedsReview'
    | 'profilePictureIngestion'
    | 'profilePictureNsfwLevel'
    | 'profilePictureBlockedFor'
  >
) => ({
  url: row.profilePictureUrl,
  needsReview: row.profilePictureNeedsReview,
  ingestion: row.profilePictureIngestion,
  nsfwLevel: row.profilePictureNsfwLevel,
  blockedFor: row.profilePictureBlockedFor,
});

/**
 * The `profileImageSelect` payload from a row's `ProfilePicture` columns, or null for a picture
 * under an owner-hidden review hold; also used by the user profile read (`getUserWithProfileRow`), which selects the
 * same columns.
 */
export function profilePictureOf(
  row: Pick<CreatorRow, Extract<keyof CreatorRow, `profilePicture${string}`>>
) {
  // An avatar is display only: everyone, moderators included, gets the stripped row.
  return withoutHeldPicture(
    row.profilePictureId !== null
      ? imageForViewer(
          {
            id: row.profilePictureId,
            name: row.profilePictureName,
            url: row.profilePictureUrl,
            nsfwLevel: row.profilePictureNsfwLevel,
            hash: row.profilePictureHash,
            userId: row.profilePictureUserId,
            ingestion: row.profilePictureIngestion,
            type: row.profilePictureType,
            width: row.profilePictureWidth,
            height: row.profilePictureHeight,
            metadata: row.profilePictureMetadata,
          },
          false
        )
      : null,
    row.profilePictureNeedsReview
  );
}

/**
 * Two Kysely statements, one after the other on ONE pooled connection, mapped to the Prisma shape: the user (`getUserCreatorRow`, with links, rank, cosmetics, profile picture and
 * the model count), then, once its id is known, its stats (`getUserStatRow`). The stats are the
 * "UserStat" VIEW, so they are read by that id as a parameter rather than joined to "User": a join
 * cannot reach into the view's per-user aggregates, and a username lookup would compute them for
 * every user (see hot-reads.db.ts).
 */
export async function readUserCreatorViaKysely(
  db: Kysely<DB>,
  where: UserCreatorWhere
): Promise<UserCreatorRead> {
  const found = await db.connection().execute(async (conn) => {
    const row = await withSpan('user:getCreator:findUser', () =>
      getUserCreatorRow(conn, {
        id: where.id,
        username: where.username,
        systemUserId: constants.system.user.id,
        systemUsername: constants.system.user.username,
      })
    );
    if (!row) return null;
    const stats = await withSpan('user:getCreator:userStats', () => getUserStatRow(conn, row.id));
    return { row, stats };
  });
  if (!found) return null;
  const { row, stats } = found;

  const user = {
    id: row.id,
    image: fallbackUserImage(row.image, fallbackPictureOf(row)),
    username: row.username,
    muted: row.muted,
    bannedAt: row.bannedAt,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
    publicSettings: row.publicSettings,
    settings: row.settings,
    excludeFromLeaderboards: row.excludeFromLeaderboards,
    excludeFromEventPoints: Flags.hasFlag(row.flags, UserFlag.ExcludeFromEventPoints),
    memorialized: Flags.hasFlag(row.flags, UserFlag.Memorialized),
    links: row.links,
    stats: stats ?? null,
    rank:
      row.rankUserId !== null
        ? {
            leaderboardRank: row.leaderboardRank,
            leaderboardId: row.leaderboardId,
            leaderboardTitle: row.leaderboardTitle,
            leaderboardCosmetic: row.leaderboardCosmetic,
          }
        : null,
    cosmetics: row.cosmetics.map((cosmetic) => ({
      data: cosmetic.data,
      cosmetic: {
        id: cosmetic.cosmeticId,
        name: cosmetic.cosmeticName,
        description: cosmetic.cosmeticDescription,
        type: cosmetic.cosmeticType,
        source: cosmetic.cosmeticSource,
        data: cosmetic.cosmeticData,
      },
    })),
    // Shared by every viewer (cached, edge-cached), so the owner gets no exception here.
    profilePicture: servableProfilePicture(
      profilePictureOf(row),
      row.profilePictureNeedsReview,
      row.profilePictureModelRestricted,
      row.profilePictureBlockedFor
    ),
  };

  return { user: user as unknown as UserCreatorUser, modelCount: row.modelCount ?? 0 };
}

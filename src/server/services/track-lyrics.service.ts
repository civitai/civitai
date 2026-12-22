import { Prisma } from '@prisma/client';
import { credentialViews } from '~/server/auth/full-user-credential';
import { NsfwLevel } from '~/server/common/enums';
import { imageReviewedSql, ownerSeesOwnHoldSql } from '~/server/common/image-visibility';
import { dbRead } from '~/server/db/client';
import type { LyricLine } from '~/server/schema/media.schema';
import { lyricLineSchema } from '~/server/schema/media.schema';
import { TRACK_LYRICS_ENTITY_TYPE } from '~/server/services/audio-scan/track-lyrics';
import { getVisibleSongIds } from '~/server/services/image-visibility.service';
import { throwAuthorizationError, throwBadRequestError } from '~/server/utils/errorHandling';
import type { MediaCredentialViewer } from '~/server/utils/image-media-visibility';
import { canViewImageMedia } from '~/server/utils/image-media-visibility';
import { SONGS_UNAVAILABLE_MESSAGE } from '~/shared/form-graph/generation/audio/song-metadata';
import { MediaType } from '~/shared/utils/prisma/enums';

/**
 * The song's lyrics have their own clean text-scan verdict, as SQL over the song `Image` aliased
 * `alias`. The lyrics reader and the songs search index both show lyrics only under it.
 */
export const songLyricsCleanSql = (alias: string) => Prisma.sql`EXISTS (
  SELECT 1 FROM "EntityModeration" em
  WHERE em."entityType" = ${TRACK_LYRICS_ENTITY_TYPE} AND em."entityId" = ${Prisma.raw(alias)}.id
    AND em.status = 'Succeeded' AND em.blocked IS NOT TRUE
)`;

/**
 * A song's stored lyric lines for its detail view, or null: for a song the viewer may not open, and
 * for one not yet reviewed or blocked, whoever is asking. A held song's lyrics reach only its
 * creator on the owner's view, under the song's own hold rule (`ownerSeesOwnHoldSql`). The lyrics'
 * own verdict is read too: a moderator's rating lock counts the song as reviewed before its lyrics
 * have one. Lyrics are the song's media, so the request domain's browsing level caps them as it
 * caps the song itself.
 */
export async function getSongLyrics({
  id,
  ctx,
}: {
  id: number;
  ctx: MediaCredentialViewer;
}): Promise<LyricLine[] | null> {
  const visible = await getVisibleSongIds({
    ids: [id],
    viewer: { user: ctx.user, features: ctx.features, ownerView: credentialViews(ctx).asOwner },
  });
  if (!visible) throw throwAuthorizationError(SONGS_UNAVAILABLE_MESSAGE);
  if (!visible.has(id)) return null;

  const ownerId = credentialViews(ctx).asOwner ? ctx.user?.id : undefined;
  const [row] = await dbRead.$queryRaw<
    { type: MediaType; nsfwLevel: number; userId: number; reviewed: boolean; lines: unknown }[]
  >`
    SELECT i.type, i."nsfwLevel", i."userId",
      (${imageReviewedSql()} AND i."blockedFor" IS NULL AND i."nsfwLevel" != ${
    NsfwLevel.Blocked
  } AND (i."needsReview" IS NULL${
    ownerId ? Prisma.sql` OR ${ownerSeesOwnHoldSql(ownerId)}` : Prisma.empty
  })
        AND ${songLyricsCleanSql('i')}) AS reviewed,
      tl.lines
    FROM "Image" i
    LEFT JOIN "TrackLyrics" tl ON tl."imageId" = i.id
    WHERE i.id = ${id}
  `;
  if (!row) return null;
  if (row.type !== MediaType.audio) throw throwBadRequestError('Only songs have lyrics');
  if (!row.reviewed || row.lines == null) return null;
  if (!canViewImageMedia(ctx, { nsfwLevel: row.nsfwLevel, user: { id: row.userId } })) return null;
  const parsed = lyricLineSchema.array().safeParse(row.lines);
  return parsed.success && parsed.data.length ? parsed.data : null;
}

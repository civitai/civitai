import { Prisma } from '@prisma/client';
import { moderatorWithheldSql } from '@civitai/shared/retracted-media-tier';
import { sql } from 'kysely';
import {
  songScanLevel,
  TRACK_LYRICS_ENTITY_TYPE,
  TRACK_LYRICS_LANGUAGE_ENTITY_TYPE,
} from '@civitai/db-queries/profile-picture-clear';
import { judgeRatingFloor } from '~/server/common/judge-rating';
import { hasBlockMarker } from '~/server/common/image-block-marker';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { ImageIngestionStatus, MediaType } from '~/shared/utils/prisma/enums';

export { TRACK_LYRICS_ENTITY_TYPE, TRACK_LYRICS_LANGUAGE_ENTITY_TYPE };

/** A song's level from its own scans (`songScanLevel`), read from the primary. */
export async function songLevel(song: { id: number; userId: number }) {
  const [verdicts, track] = await Promise.all([
    // primary: re-rated right after one of these verdicts was written
    dbWrite.entityModeration.findMany({
      where: {
        entityId: song.id,
        entityType: { in: [TRACK_LYRICS_ENTITY_TYPE, TRACK_LYRICS_LANGUAGE_ENTITY_TYPE] },
      },
      select: { entityType: true, nsfwLevel: true, result: true },
    }),
    // primary: re-rated right after the cover was scanned, replaced or removed
    dbWrite.track.findUnique({
      where: { imageId: song.id },
      select: {
        coverImage: {
          select: {
            userId: true,
            postId: true,
            ingestion: true,
            nsfwLevel: true,
            blockedFor: true,
          },
        },
      },
    }),
  ]);

  return songScanLevel(song, verdicts ?? [], track?.coverImage);
}

/**
 * Marks songs whose title differs from `scannedTitle` as scanned with it and returns them: the
 * caller scans exactly those. The marker, not the text scan's contentHash dedupe, is what stops
 * a resend on the XGuard and shadow paths. `onlyPublished` claims only songs whose post is
 * public (or scheduled), checked in the same UPDATE.
 */
export async function claimSongTitleScans(
  imageIds: number[],
  { onlyPublished = false }: { onlyPublished?: boolean } = {}
) {
  if (!imageIds.length) return [];
  const published = onlyPublished
    ? Prisma.sql`AND EXISTS (SELECT 1 FROM "Post" p WHERE p.id = "Image"."postId" AND p."publishedAt" IS NOT NULL)`
    : Prisma.empty;
  return dbWrite.$queryRaw<{ id: number; title: string | null }[]>`
    UPDATE "Image"
    SET "metadata" = CASE WHEN COALESCE("metadata", '{}'::jsonb) ? 'title'
      THEN COALESCE("metadata", '{}'::jsonb) || jsonb_build_object('scannedTitle', "metadata"->'title')
      ELSE COALESCE("metadata", '{}'::jsonb) - 'scannedTitle' END
    WHERE id = ANY(${imageIds}::int[]) AND type = 'audio'
      AND ("metadata"->>'title') IS DISTINCT FROM ("metadata"->>'scannedTitle')
      ${published}
    RETURNING id, "metadata"->>'title' AS title
  `;
}

/** Gives back a claim whose scan was never sent, unless a later claim replaced it. */
async function releaseSongTitleScan(imageId: number, title: string | null) {
  await dbWrite.$executeRaw`
    UPDATE "Image" SET "metadata" = "metadata" - 'scannedTitle'
    WHERE id = ${imageId} AND ("metadata"->>'scannedTitle') IS NOT DISTINCT FROM ${title}
  `;
}

/**
 * Runs `submit`, the scan of a song whose title `claim` holds. A submit that throws wrote no pending
 * scan for the retry job, so the claim is given back for the next save or publish; the error is
 * rethrown for the caller to log.
 */
export async function submitClaimedTitleScan<T>(
  claim: { id: number; title: string | null } | undefined,
  submit: () => Promise<T>
) {
  try {
    return await submit();
  } catch (error) {
    if (claim)
      await releaseSongTitleScan(claim.id, claim.title).catch((releaseError: Error) =>
        logToAxiom({
          name: 'song-title-scan',
          type: 'error',
          message: releaseError.message,
          payload: { songId: claim.id },
        })
      );
    throw error;
  }
}

/** Reads before giving up on a level another writer keeps moving: a race, not a loop. */
const RATE_ATTEMPTS = 3;

export type SongRateOptions = {
  /**
   * A moderator rated one of the song's inputs (its cover), so the song follows it down as well as
   * up: to the highest of its inputs, a collection judge's rating and its owner's own rating.
   */
  lower?: boolean;
};

/**
 * Raises a decided song's level to `songLevel` after one of its inputs changed, and runs `onRated`
 * with the level when it changed. It never lowers it unless `lower`: a level above the inputs may be
 * the owner's own raise, which is not locked. A blocked or undecided song is left to its own scan,
 * and a locked level is a moderator's review; neither is touched. A collection judge's rating stays
 * a floor.
 */
export async function rateSong(
  songId: number,
  onRated: (nsfwLevel: number) => Promise<void>,
  { lower = false }: SongRateOptions = {}
) {
  for (let attempt = 0; attempt < RATE_ATTEMPTS; attempt++) {
    const written = await writeSongLevel(songId, lower);
    if (written === 'changed') continue;
    if (written !== null) await onRated(written);
    return written;
  }
  return null;
}

/**
 * Reads, computes and writes the level once. 'changed' when the row moved between the read and the
 * write, so the caller reads again: dropping it would leave the song rated by the stale read.
 */
async function writeSongLevel(songId: number, lower: boolean): Promise<number | 'changed' | null> {
  // primary: guards the level write below
  const song = await dbWrite.image.findUnique({
    where: { id: songId },
    select: {
      userId: true,
      type: true,
      ingestion: true,
      nsfwLevel: true,
      nsfwLevelLocked: true,
      blockedFor: true,
      metadata: true,
    },
  });
  if (
    !song ||
    song.type !== MediaType.audio ||
    song.ingestion !== ImageIngestionStatus.Scanned ||
    hasBlockMarker(song) ||
    (song.nsfwLevelLocked && song.nsfwLevel !== 0)
  )
    return null;

  const inputs = Math.max(
    await songLevel({ id: songId, userId: song.userId }),
    judgeRatingFloor(song.metadata)
  );
  // Otherwise only ever raised: a level above the inputs is someone's rating (an owner's own raise
  // is not locked), and a race between two re-rates then ends at the higher one.
  const level = lower
    ? Math.max(inputs, await ownerRating(songId, song.userId))
    : Math.max(song.nsfwLevel, inputs);
  if (level === song.nsfwLevel) return null;
  if (level < song.nsfwLevel) return lowerSongLevel(songId, song.nsfwLevel, level);
  // Written only over the level read above; a block or a lock since then is seen on the next read.
  const { count } = await dbWrite.image.updateMany({
    where: {
      id: songId,
      type: MediaType.audio,
      ingestion: ImageIngestionStatus.Scanned,
      blockedFor: null,
      nsfwLevel: song.nsfwLevel,
      OR: [{ nsfwLevelLocked: false }, { nsfwLevel: 0 }],
    },
    // A lock on no level is not a rating, so it goes, as the scan's write drops it.
    data: { nsfwLevel: level, nsfwLevelLocked: false },
  });
  return count ? level : 'changed';
}

/** The level the song's owner asked for on it (an applied raise records one), unless declined. */
async function ownerRating(songId: number, ownerId: number) {
  // primary: read beside the level it floors
  const request = await dbWrite.imageRatingRequest.findUnique({
    where: { imageId_userId: { imageId: songId, userId: ownerId } },
    select: { nsfwLevel: true, status: true },
  });
  return request && request.status !== 'Unactioned' ? request.nsfwLevel : 0;
}

/**
 * Writes `to` over `from`, the same guards as a raise plus the loosening fence: a song withheld
 * from a moderator without the CSAM grant keeps its level. No actor holds a grant here.
 */
async function lowerSongLevel(songId: number, from: number, to: number) {
  // Lazy: post.service reaches this module, and loading kyselyDb at import time opens its pool,
  // which fails in every unit test of post.service where no database URL is set.
  const { kyselyWrite } = await import('~/server/db/kyselyDb');
  const written = await kyselyWrite
    .updateTable('Image as i')
    .set({ nsfwLevel: to, nsfwLevelLocked: false, updatedAt: new Date() })
    .where('i.id', '=', songId)
    .where('i.type', '=', MediaType.audio)
    .where('i.ingestion', '=', ImageIngestionStatus.Scanned)
    .where('i.blockedFor', 'is', null)
    .where('i.nsfwLevel', '=', from)
    .where('i.nsfwLevelLocked', '=', false)
    .where(sql<boolean>`NOT ${sql.raw(moderatorWithheldSql('i', { csamReview: false }))}`)
    .returning('i.id')
    .execute();
  return written.length ? to : 'changed';
}

/** The song whose own cover link names this image, if any. */
export async function songOfCover(coverId: number) {
  // primary: the cover's scan verdict was just written
  const track = await dbWrite.track.findUnique({
    where: { coverImageId: coverId },
    select: { imageId: true },
  });
  return track?.imageId ?? null;
}

type SongReRater = (songId: number, options?: SongRateOptions) => Promise<void>;

declare global {
  // eslint-disable-next-line no-var
  var __civitaiSongReRater: SongReRater | undefined;
}

/**
 * The moderation registry sets this when it loads (at server start, `instrumentation.ts`) to the
 * scan pipeline's `rerateSong`. A level setter in the image service re-rates through it: importing
 * the pipeline there would put the pipeline in the image service's import cycle. On `globalThis`,
 * as `setTextScanVerdictApplier` is: the build emits this module more than once.
 */
export function setSongReRater(next: SongReRater) {
  globalThis.__civitaiSongReRater = next;
}

/** Re-rates a song through the registered re-rater, logging rather than throwing. `source` names the
 *  caller in the log. */
export async function rerateSongSafely(songId: number, source: string, options?: SongRateOptions) {
  try {
    const rerate = globalThis.__civitaiSongReRater;
    if (!rerate) throw new Error('song re-rater not registered');
    // Options only when given: every other caller re-rates by id alone, as before.
    await (options ? rerate(songId, options) : rerate(songId));
  } catch (error) {
    logToAxiom({
      name: 'song-rating',
      type: 'error',
      message: (error as Error).message,
      payload: { songId, source },
    });
  }
}

/** Re-rates the song whose own cover this image is, after the image's level changed. Never throws. */
export async function rerateSongOfRatedCover(coverId: number, options?: SongRateOptions) {
  try {
    const songId = await songOfCover(coverId);
    if (songId !== null)
      await (options?.lower
        ? rerateSongSafely(songId, 'cover', options)
        : rerateSongSafely(songId, 'cover'));
  } catch (error) {
    logToAxiom({
      name: 'song-rating',
      type: 'error',
      message: (error as Error).message,
      payload: { coverId },
    });
  }
}

import { escape as escapeHtml } from 'he';
import pLimit from 'p-limit';
import * as z from 'zod';
import { NsfwLevel } from '~/server/common/enums';
import { POST_TITLE_MAX_LENGTH, SONG_KEY_MAX_LENGTH } from '~/server/common/constants';
import {
  createPostWithImagesHandler,
  updatePostHandler,
} from '~/server/controllers/post.controller';
import type { ProtectedContext } from '~/server/createContext';
import { dbRead, dbWrite } from '~/server/db/client';
import { stageGenerationOutputImage } from '~/server/services/blocks/block-image-upload.service';
import { recordMintedUploadKey } from '~/server/services/image-upload-action.service';
import { deletePost, setSongCover, setSongGenre } from '~/server/services/post.service';
import { withDistributedLock } from '~/server/utils/distributed-lock';
import type { SongGenre } from '~/shared/constants/song-genres';
import { ImageIngestionStatus, MediaType } from '~/shared/utils/prisma/enums';

/**
 * One-off import of the radio.civitai.com songs: each song becomes its own post, owned by the
 * account the caller names, posted as a draft so it goes through the song scan like an upload. The
 * scan's transcript becomes the song's lyrics and is timed. `publishScannedRadioSongs` publishes
 * the drafts whose scan rated them PG or PG-13.
 */

/** The station a song played on, keyed by the radio's station id (its name changed on some). */
export const RADIO_STATION_GENRES: Record<string, SongGenre> = {
  '80s-boomerang-fm': 'Pop',
  '813-fm-nihonga-metal': 'Metal',
  'abyss-fm': 'Metal',
  'afds-traphouse-edmmetal-station-fm665': 'Electronic',
  aithug: 'Hip-Hop',
  'algosurf-exotica-fm': 'Electronic',
  americana: 'Country',
  'antigrav-fm': 'Electronic',
  astrogator: 'Electronic',
  'atmospheric-breakcore-radio': 'Electronic',
  'axiom-eq': 'Other',
  'bedside-passions': 'R&B',
  'catcappella-pure-vocal-cat-harmonies': 'Other',
  'celtic-edm': 'Dance',
  'chill-instrumental-score': 'Ambient',
  'cyber-monk-fm-909': 'Lo-fi',
  death: 'Metal',
  'die-eier-von-satan': 'Other',
  'f42-metalparty': 'Metal',
  'f42-punkparty': 'Punk',
  'fang-clan-radio': 'Soundtrack',
  fm203: 'Electronic',
  'focus-mode-lo-fi-hip-hop': 'Lo-fi',
  'future-funk-fm-897': 'Dance',
  genx80s: 'Pop',
  'global-fusion-circuit': 'Jazz',
  'golden-era-groove': 'Dance',
  'groovestate-fm-945': 'House',
  'iron-neon-fm': 'Rock',
  'latin-ai-fm': 'Latin',
  'liquid-jazz-fm-986': 'Electronic',
  'lowlife-hi-fi': 'Lo-fi',
  'lowlife-hi-fi-2': 'Lo-fi',
  metalove: 'Metal',
  'mirage-fm': 'Electronic',
  'neon-noir-eros': 'Synthwave',
  'neon-rain-fm': 'Pop',
  'neuro-fm': 'Techno',
  'no-mad-metal': 'Metal',
  nullhypercore: 'Electronic',
  'post-collapse-capital-fm-718': 'Lo-fi',
  'progressive-rock': 'Rock',
  'psy-tech': 'Techno',
  radiiouzz: 'Electronic',
  'radio-free-ultramerica': 'Pop',
  'rain-fm': 'Synthwave',
  'redshift-fm': 'Electronic',
  'rileys-all-nighter': 'Electronic',
  'sci-fi-chill-1015': 'Ambient',
  scorden3dtm: 'Metal',
  'soul-fusion-fm': 'R&B',
  'straight-thuggin-979-2': 'Hip-Hop',
  'subliminal-radio-xiii': 'Hip-Hop',
  'succubus-pulse-fm': 'House',
  'sunset-chill-fm': 'Lo-fi',
  'swingbot-1035': 'Jazz',
  techyes: 'Techno',
  'the-curator-fm-1015': 'Classical',
  'the-dead-of-night': 'Synthwave',
  'toku-fm': 'Pop',
  'undertale-epic-boss-rush': 'Soundtrack',
  'urban-anarchy-fm': 'Metal',
  'wheat-life-1015': 'Hip-Hop',
  'wipout-2097-the-grid': 'Electronic',
};

/** A station made to try the radio out: its songs are not imported. */
const SKIPPED_STATIONS = new Set(['test']);

/** The post image for an imported song: a server-staged file that carries no generation workflow. */
export function radioSongImage<T extends { metadata?: object | null }>(
  audio: T,
  metadata: Record<string, unknown>
) {
  return {
    ...audio,
    type: MediaType.audio,
    index: 0,
    metadata: { ...audio.metadata, ...metadata },
    serverMintedUrl: true,
    songSource: 'radio-import' as const,
  };
}

/** One row of the radio's export, only the fields the import reads. */
export const radioSongSchema = z.object({
  id: z.string().min(1),
  title: z.string().trim().min(1),
  audioUrl: z.url(),
  coverUrl: z.url().nullish(),
  durationSeconds: z.number().positive(),
  bpm: z.number().nullish(),
  key: z.string().nullish(),
  channel: z.object({
    id: z.string().min(1),
    displayName: z.string().trim().min(1),
    createdBy: z.coerce.number().int().positive(),
  }),
});
export type RadioSong = z.infer<typeof radioSongSchema>;

/** Where a radio post keeps the song it came from, so a re-run finds it. */
type RadioPostMetadata = {
  radioSongId?: string;
  radioStationId?: string;
  /** Set when a moderator or a hold took the post down; such a post is never republished here. */
  unpublishedAt?: string;
  prevPublishedAt?: string;
};

export type RadioSongPlan =
  | { status: 'skipped'; reason: 'test-station' }
  | { status: 'failed'; reason: 'unmapped-station' }
  | {
      status: 'ready';
      genre: SongGenre;
      title: string;
      metadata: { duration: number; title: string; bpm?: number; key?: string };
    };

/** What the import would post for `song`, before anything is fetched or written. */
export function planRadioSong(song: RadioSong): RadioSongPlan {
  if (SKIPPED_STATIONS.has(song.channel.id)) return { status: 'skipped', reason: 'test-station' };
  const genre = RADIO_STATION_GENRES[song.channel.id];
  if (!genre) return { status: 'failed', reason: 'unmapped-station' };
  const title = song.title.slice(0, POST_TITLE_MAX_LENGTH);
  const key = song.key?.trim();
  return {
    status: 'ready',
    genre,
    title,
    metadata: {
      duration: song.durationSeconds,
      title,
      ...(song.bpm ? { bpm: song.bpm } : {}),
      ...(key && key.length <= SONG_KEY_MAX_LENGTH ? { key } : {}),
    },
  };
}

/** The post's credit: the station, and the station's creator unless their account is gone. */
export function radioCreditHtml(station: string, creator: string | null) {
  const from = `From <strong>${escapeHtml(station)}</strong> on Civitai Radio`;
  if (!creator) return `<p>${from}.</p>`;
  const name = escapeHtml(creator);
  return `<p>${from}, powered by <a href="/user/${encodeURIComponent(creator)}">@${name}</a>.</p>`;
}

async function findRadioPost(ownerId: number, songId: string) {
  // primary: decides whether this song is posted again
  return dbWrite.post.findFirst({
    where: { userId: ownerId, metadata: { path: ['radioSongId'], equals: songId } },
    select: { id: true, images: { where: { type: MediaType.audio }, select: { id: true } } },
  });
}

async function creatorName(userId: number) {
  const user = await dbRead.user.findUnique({
    where: { id: userId },
    select: { username: true, deletedAt: true },
  });
  return user && !user.deletedAt && user.username ? user.username : null;
}

export type RadioImportResult = {
  id: string;
  status: 'imported' | 'exists' | 'repaired' | 'skipped' | 'failed' | 'dry-run';
  reason?: string;
  genre?: SongGenre;
  postId?: number;
  imageId?: number;
  coverError?: string;
};

const errorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : 'unknown error').slice(0, 300);

/**
 * Gives a posted song whatever of its genre and cover it lacks: run after the post is made, and
 * again on a re-run, so a step that failed once is finished rather than reported as done.
 */
async function finishRadioSong({
  imageId,
  song,
  genre,
  ctx,
}: {
  imageId: number;
  song: RadioSong;
  genre: SongGenre;
  ctx: ProtectedContext;
}) {
  // primary: decides which steps still have to run
  const track = await dbWrite.track.findUnique({
    where: { imageId },
    select: { genre: true, coverImageId: true },
  });
  let changed = false;
  if (!track?.genre) {
    await setSongGenre({ id: imageId, genre, user: ctx.user });
    changed = true;
  }

  // A song posts without its cover rather than not at all; the result says why.
  let coverError: string | undefined;
  if (song.coverUrl && !track?.coverImageId) {
    try {
      const cover = await stageGenerationOutputImage({
        imageUrl: song.coverUrl,
        width: null,
        height: null,
        source: 'radio-import-cover',
      });
      // setSongCover takes a key only once it is recorded as issued to the owner, as an upload's is.
      if (!(await recordMintedUploadKey(cover.url, ctx.user.id, ctx.track)))
        throw new Error('could not record the cover upload');
      await setSongCover({
        id: imageId,
        cover: { ...cover, type: MediaType.image },
        user: ctx.user,
        asModerator: false,
      });
      changed = true;
    } catch (error) {
      coverError = errorMessage(error);
    }
  }
  return { changed, coverError };
}

async function importRadioSong(
  song: RadioSong,
  ctx: ProtectedContext,
  dryRun: boolean
): Promise<RadioImportResult> {
  const plan = planRadioSong(song);
  if (plan.status !== 'ready') return { id: song.id, status: plan.status, reason: plan.reason };
  const { genre } = plan;

  const existing = await findRadioPost(ctx.user.id, song.id);
  if (existing) {
    const imageId = existing.images[0]?.id;
    const base = { id: song.id, genre, postId: existing.id, imageId };
    if (dryRun || !imageId) return { ...base, status: 'exists' };
    const finished = await finishRadioSong({ imageId, song, genre, ctx });
    return {
      ...base,
      status: finished.changed ? 'repaired' : 'exists',
      coverError: finished.coverError,
    };
  }

  const creator = await creatorName(song.channel.createdBy);
  if (dryRun) return { id: song.id, status: 'dry-run', genre, reason: creator ?? 'station only' };

  const audio = await stageGenerationOutputImage({
    imageUrl: song.audioUrl,
    width: null,
    height: null,
    source: 'radio-import',
    audio: true,
  });
  // A draft: the song is scanned first, and only a PG or PG-13 verdict is published.
  const post = await createPostWithImagesHandler({
    input: {
      title: plan.title,
      detail: radioCreditHtml(song.channel.displayName, creator),
      publish: false,
      images: [radioSongImage(audio, plan.metadata)],
    },
    ctx,
  });
  const imageId = post.imageIds[0];
  try {
    // Merged, so no key already on the post is lost.
    const radio = {
      radioSongId: song.id,
      radioStationId: song.channel.id,
    } satisfies RadioPostMetadata;
    await dbWrite.$executeRaw`
      UPDATE "Post" SET "metadata" = COALESCE("metadata", '{}'::jsonb) || ${JSON.stringify(
        radio
      )}::jsonb
      WHERE id = ${post.id}
    `;
  } catch (error) {
    // Without its radio id a re-run cannot find the post and would post the song again.
    const removed = await deletePost({
      id: post.id,
      isModerator: ctx.user.isModerator,
      actor: ctx.user,
    }).then(
      () => true,
      () => false
    );
    if (removed) throw error;
    // The post stays without its radio id: report it so it can be removed by hand.
    return {
      id: song.id,
      status: 'failed',
      genre,
      postId: post.id,
      imageId,
      reason: `orphan post, remove it: ${errorMessage(error)}`,
    };
  }

  const base = { id: song.id, genre, postId: post.id, imageId };
  try {
    const { coverError } = await finishRadioSong({ imageId, song, genre, ctx });
    return { ...base, status: 'imported', coverError };
  } catch (error) {
    // The post stands and a re-run finishes it.
    return { ...base, status: 'failed', reason: errorMessage(error) };
  }
}

/** One import of a song at a time, so a chunk sent again while the first is running posts nothing twice. */
async function importRadioSongOnce(song: RadioSong, ctx: ProtectedContext, dryRun: boolean) {
  const result = await withDistributedLock(
    { key: `radio-import:${ctx.user.id}:${song.id}`, ttl: 30, maxRetries: 0, autoRenew: true },
    () => importRadioSong(song, ctx, dryRun)
  );
  return result ?? { id: song.id, status: 'skipped' as const, reason: 'in-progress' };
}

export async function importRadioSongs({
  songs,
  ctx,
  dryRun,
  concurrency,
}: {
  songs: RadioSong[];
  ctx: ProtectedContext;
  dryRun: boolean;
  concurrency: number;
}) {
  const limit = pLimit(concurrency);
  return Promise.all(
    songs.map((song) =>
      limit(() =>
        importRadioSongOnce(song, ctx, dryRun).catch(
          (error): RadioImportResult => ({
            id: song.id,
            status: 'failed',
            reason: errorMessage(error),
          })
        )
      )
    )
  );
}

const PUBLISHABLE_LEVELS: number[] = [NsfwLevel.PG, NsfwLevel.PG13];

/** A post a moderator or a hold unpublished: the import never publishes it again. */
export function wasTakenDown(metadata: unknown) {
  const { unpublishedAt, prevPublishedAt } = (metadata ?? {}) as RadioPostMetadata;
  return !!(unpublishedAt || prevPublishedAt);
}

export type RadioPublishResult = {
  postId: number;
  radioSongId: string;
  status: 'published' | 'pending-scan' | 'held' | 'taken-down' | 'no-song' | 'failed' | 'dry-run';
  ingestion?: string;
  nsfwLevel?: number;
  reason?: string;
};

/**
 * The owner's radio drafts, each published once its song is scanned at PG or PG-13. A song still
 * being scanned is left for the next run; one rated higher, or blocked, stays a draft. A post a
 * moderator or a hold took down is never republished.
 */
export async function publishScannedRadioSongs({
  ctx,
  dryRun,
  limit,
}: {
  ctx: ProtectedContext;
  dryRun: boolean;
  limit: number;
}) {
  // primary: a draft published a moment ago must not be published twice
  const drafts = await dbWrite.post.findMany({
    where: { userId: ctx.user.id, publishedAt: null },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      metadata: true,
      images: {
        where: { type: MediaType.audio },
        select: { ingestion: true, nsfwLevel: true, needsReview: true, blockedFor: true },
      },
    },
  });
  const radio = drafts
    .map((post) => {
      const metadata = (post.metadata ?? {}) as RadioPostMetadata;
      return {
        ...post,
        radioSongId: metadata.radioSongId,
        takenDown: wasTakenDown(metadata),
      };
    })
    .filter((post): post is typeof post & { radioSongId: string } => !!post.radioSongId);

  // `limit` caps the publishes, not the drafts read: drafts that stay drafts would otherwise fill
  // every batch once there are more of them than `limit`.
  let attempts = 0;
  const results: RadioPublishResult[] = [];
  for (const post of radio) {
    if (attempts >= limit) break;
    const base = { postId: post.id, radioSongId: post.radioSongId };
    if (post.takenDown) {
      results.push({ ...base, status: 'taken-down' });
      continue;
    }
    const [song] = post.images;
    if (!song) {
      results.push({ ...base, status: 'no-song' });
      continue;
    }
    const verdict = { ingestion: song.ingestion, nsfwLevel: song.nsfwLevel };
    if (song.ingestion !== ImageIngestionStatus.Scanned) {
      results.push({ ...base, ...verdict, status: 'pending-scan' });
      continue;
    }
    // A hold on a draft's song marks the song, not the post.
    if (!PUBLISHABLE_LEVELS.includes(song.nsfwLevel) || song.needsReview || song.blockedFor) {
      results.push({ ...base, ...verdict, status: 'held' });
      continue;
    }
    attempts++;
    if (dryRun) {
      results.push({ ...base, ...verdict, status: 'dry-run' });
      continue;
    }
    try {
      await updatePostHandler({ input: { id: post.id, publishedAt: new Date() }, ctx });
      results.push({ ...base, ...verdict, status: 'published' });
    } catch (error) {
      // The publish write comes before its side effects, so a throw can leave the post live.
      // primary: read-your-write after the publish
      const after = await dbWrite.post.findUnique({
        where: { id: post.id },
        select: { publishedAt: true },
      });
      results.push({
        ...base,
        ...verdict,
        status: after?.publishedAt ? 'published' : 'failed',
        reason: errorMessage(error),
      });
    }
  }
  return results;
}

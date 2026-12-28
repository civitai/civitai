import { getWorkflow } from '@civitai/orchestration-client';
import type { WorkflowTemplate } from '@civitai/orchestration-client';
import { randomUUID } from 'crypto';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { redis, REDIS_KEYS, type RedisKeyTemplateCache } from '~/server/redis/client';
import type { MusicTags, TaggingResult } from '~/server/services/audio-scan/song-music-tags';
import {
  buildMusicTaggingStep,
  nextSongTaggingStep,
  readMusicTagging,
} from '~/server/services/audio-scan/song-music-tags';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { submitWorkflowWithRetry } from '~/server/services/orchestrator/workflows';
import { withDistributedLock } from '~/server/utils/distributed-lock';
import { isAllowedImageScanUrl, normalizeImageScanUrl } from '~/server/utils/image-scan-url';

const LOG_NAME = 'song-music-tags';
// A short wait: a cold tagger outlasts it, and the next request reads the workflow instead of
// submitting another.
const WAIT_SECONDS = 5;
const SUBMIT_TIMEOUT_MS = 15_000;
const RUNNING_TTL_SECONDS = 10 * 60;
// A song the tagger could not read is not tried again for this long (its audio does not change);
// after an error (an outage, a timeout), only for the shorter time.
const FAILED_TTL_SECONDS = 7 * 24 * 60 * 60;
const ERROR_TTL_SECONDS = 5 * 60;

const runningKey = (id: number) =>
  `${REDIS_KEYS.CACHES.SONG_TAGGING_RUNNING}:${id}` as RedisKeyTemplateCache;
const failedKey = (id: number) =>
  `${REDIS_KEYS.CACHES.SONG_TAGGING_FAILED}:${id}` as RedisKeyTemplateCache;

export type SongTagging =
  | { state: 'tagged'; tags?: MusicTags }
  | { state: 'pending' }
  | { state: 'none' };

/**
 * Tags a song with the orchestrator's musicTagging step: `tags` when they are new, for the caller to
 * store (`applySongMusicTags`); `tagged` without them when the song already has its scores;
 * `pending` while the tagger runs; `none` when it can't tag the song, which leaves the genre to the
 * owner.
 */
export async function tagSong(imageId: number): Promise<SongTagging> {
  // primary: the song was just created, and a tag write may have just landed
  const song = await dbWrite.image.findUnique({
    where: { id: imageId },
    select: { url: true, type: true, track: { select: { musicTags: true } } },
  });
  if (song?.track?.musicTags != null) return { state: 'tagged' };
  const [failed, runningWorkflowId] = await Promise.all([
    redis.get(failedKey(imageId)),
    redis.get(runningKey(imageId)),
  ]);
  const step = nextSongTaggingStep({
    song: song && { type: song.type, urlAllowed: isAllowedImageScanUrl(song.url) },
    failed: failed != null,
    runningWorkflowId,
  });
  if (step.action === 'done' || !song) return { state: 'none' };

  // One tagging per song at a time; a request that loses the lock reports it pending.
  const outcome = await withDistributedLock(
    { key: `song-music-tags:${imageId}`, ttl: SUBMIT_TIMEOUT_MS / 1000 + 15, maxRetries: 0 },
    () =>
      step.action === 'read'
        ? readTaggingWorkflow(step.workflowId)
        : submitTagging(imageId, song.url)
  ).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  if (!outcome) return { state: 'pending' };
  return settle(imageId, outcome);
}

async function readTaggingWorkflow(workflowId: string) {
  const { data } = await getWorkflow({
    client: internalOrchestratorClient,
    path: { workflowId },
  });
  // A failed read says nothing about the tagging: keep reading it rather than start another.
  if (!data) return { workflowId, result: { state: 'running' } as const };
  return { workflowId, result: readMusicTagging(data) };
}

async function submitTagging(imageId: number, url: string) {
  const body: WorkflowTemplate = {
    externalId: randomUUID(),
    metadata: { imageId, purpose: 'songTags' },
    currencies: [],
    steps: [buildMusicTaggingStep(getEdgeUrl(normalizeImageScanUrl(url), { type: 'audio' }))],
  };
  const { data } = await submitWorkflowWithRetry(
    { client: internalOrchestratorClient, query: { wait: WAIT_SECONDS }, body },
    // One attempt: a retry could outlive the lock and submit a second workflow.
    { perAttemptTimeoutMs: SUBMIT_TIMEOUT_MS, maxAttempts: 1 }
  );
  // An upstream error or a timed-out attempt resolves with no workflow: an error, not a verdict.
  if (!data) throw new Error('song tagging submit returned no workflow');
  return { workflowId: data.id, result: readMusicTagging(data) };
}

async function settle(
  imageId: number,
  outcome: { workflowId?: string | null; result: TaggingResult } | Error
): Promise<SongTagging> {
  try {
    if (outcome instanceof Error) throw outcome;
    const { workflowId, result } = outcome;
    if (workflowId && (result.state === 'tagged' || result.state === 'running')) {
      // Set once, never extended: a request while the result is applied reads this workflow rather
      // than submit another, and a run still unfinished when it expires is submitted again.
      // A marker that fails to write must not discard the result in hand.
      await redis
        .set(runningKey(imageId), workflowId, { EX: RUNNING_TTL_SECONDS, NX: true })
        .catch(() => undefined);
    }
    if (result.state === 'tagged') return { state: 'tagged', tags: result.tags };
    if (result.state === 'running' && workflowId) {
      return { state: 'pending' };
    }
    logToAxiom({
      type: 'warning',
      name: LOG_NAME,
      message: 'song tagging workflow returned no usable tags',
      imageId,
      workflowId,
    });
    await holdOff(imageId, FAILED_TTL_SECONDS);
  } catch (error) {
    logToAxiom({ type: 'error', name: LOG_NAME, imageId, error: safeError(error) });
    await holdOff(imageId, ERROR_TTL_SECONDS);
  }
  return { state: 'none' };
}

async function holdOff(imageId: number, seconds: number) {
  await Promise.all([
    redis.set(failedKey(imageId), '1', { EX: seconds }),
    redis.del(runningKey(imageId)),
  ]).catch(() => undefined);
}

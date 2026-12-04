import { getWorkflow } from '@civitai/orchestration-client';
import type { WorkflowTemplate } from '@civitai/orchestration-client';
import { randomUUID } from 'crypto';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { redis, REDIS_KEYS, type RedisKeyTemplateCache } from '~/server/redis/client';
import type { MeasuredPeaks } from '~/server/services/audio-scan/song-peaks';
import {
  buildAudioPeaksStep,
  nextSongPeaksStep,
  readMeasuredPeaks,
} from '~/server/services/audio-scan/song-peaks';
import { getVisibleSongIds } from '~/server/services/image-visibility.service';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { submitWorkflowWithRetry } from '~/server/services/orchestrator/workflows';
import { withDistributedLock } from '~/server/utils/distributed-lock';
import { throwAuthorizationError } from '~/server/utils/errorHandling';
import { isAllowedImageScanUrl, normalizeImageScanUrl } from '~/server/utils/image-scan-url';
import { SONGS_UNAVAILABLE_MESSAGE } from '~/shared/form-graph/generation/audio/song-metadata';

const LOG_NAME = 'song-peaks';
// Bounded wait: past this the viewer decodes the audio itself, and the next request reads the
// workflow instead of submitting another.
const WAIT_SECONDS = 5;
const SUBMIT_TIMEOUT_MS = 15_000;
// A measurement still running is read again by later requests for this long.
const RUNNING_TTL_SECONDS = 10 * 60;
// A song the orchestrator could not measure is not tried again for this long; after an error
// (an outage, a timeout), only for the shorter time.
const FAILED_TTL_SECONDS = 60 * 60;
const ERROR_TTL_SECONDS = 5 * 60;

const runningKey = (id: number) =>
  `${REDIS_KEYS.CACHES.SONG_PEAKS_RUNNING}:${id}` as RedisKeyTemplateCache;
const failedKey = (id: number) =>
  `${REDIS_KEYS.CACHES.SONG_PEAKS_FAILED}:${id}` as RedisKeyTemplateCache;

type SongPeaksViewer = Parameters<typeof getVisibleSongIds>[0]['viewer'];

/**
 * A song's waveform peaks (0-255 each), measured by the orchestrator the first time a viewer asks
 * and stored on its Track. Empty when the viewer can't open the song or the peaks aren't ready; the
 * player then decodes the audio itself.
 */
export async function getSongPeaks({
  id,
  viewer,
}: {
  id: number;
  viewer: SongPeaksViewer;
}): Promise<number[]> {
  const visible = await getVisibleSongIds({ ids: [id], viewer });
  if (!visible) throw throwAuthorizationError(SONGS_UNAVAILABLE_MESSAGE);
  const song = visible.has(id)
    ? await dbRead.image.findUnique({
        where: { id },
        select: { url: true, type: true, track: { select: { peaks: true } } },
      })
    : null;
  const [failed, runningWorkflowId] = song?.track?.peaks.length
    ? [null, null]
    : await Promise.all([redis.get(failedKey(id)), redis.get(runningKey(id))]);

  const step = nextSongPeaksStep({
    visible: visible.has(id),
    song: song && { ...song, urlAllowed: isAllowedImageScanUrl(song.url) },
    failed: failed != null,
    runningWorkflowId,
  });
  if (step.action === 'return') return step.peaks;
  if (!song) return [];

  // One measurement per song at a time; the other viewers decode it themselves meanwhile.
  const outcome = await withDistributedLock(
    { key: `song-peaks:${id}`, ttl: SUBMIT_TIMEOUT_MS / 1000 + 15, maxRetries: 0 },
    () =>
      step.action === 'read'
        ? readSongPeaksWorkflow(step.workflowId)
        : measureSongPeaks(id, song.url)
  ).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  return outcome ? settle(id, outcome) : [];
}

async function readSongPeaksWorkflow(workflowId: string) {
  const { data } = await getWorkflow({
    client: internalOrchestratorClient,
    path: { workflowId },
  });
  // A failed read says nothing about the measurement: keep reading it rather than start another.
  if (!data) return { workflowId, measured: { state: 'running' } as const };
  return { workflowId, measured: readMeasuredPeaks(data) };
}

async function measureSongPeaks(imageId: number, url: string) {
  const body: WorkflowTemplate = {
    externalId: randomUUID(),
    metadata: { imageId, purpose: 'songPeaks' },
    currencies: [],
    steps: [buildAudioPeaksStep(getEdgeUrl(normalizeImageScanUrl(url), { type: 'audio' }))],
  };
  const { data } = await submitWorkflowWithRetry(
    { client: internalOrchestratorClient, query: { wait: WAIT_SECONDS }, body },
    { perAttemptTimeoutMs: SUBMIT_TIMEOUT_MS }
  );
  // An upstream error or a timed-out attempt resolves with no workflow: an error, not a verdict.
  if (!data) throw new Error('song peaks submit returned no workflow');
  return { workflowId: data.id, measured: readMeasuredPeaks(data) };
}

/** Stores the outcome where the next request finds it, and returns the peaks to draw now. */
async function settle(
  imageId: number,
  outcome: { workflowId?: string | null; measured: MeasuredPeaks } | Error
): Promise<number[]> {
  try {
    if (outcome instanceof Error) throw outcome;
    const { workflowId, measured } = outcome;
    if (measured.state === 'measured') {
      await dbWrite.track.upsert({
        where: { imageId },
        create: { imageId, peaks: measured.peaks },
        update: { peaks: measured.peaks },
      });
      await redis.del(runningKey(imageId));
      return measured.peaks;
    }
    if (measured.state === 'running' && workflowId) {
      await redis.set(runningKey(imageId), workflowId, { EX: RUNNING_TTL_SECONDS });
      return [];
    }
    logToAxiom({
      type: 'warning',
      name: LOG_NAME,
      message: 'song peaks workflow returned no usable peaks',
      imageId,
      workflowId,
    });
    await holdOff(imageId, FAILED_TTL_SECONDS);
  } catch (error) {
    logToAxiom({ type: 'error', name: LOG_NAME, imageId, error: safeError(error) });
    await holdOff(imageId, ERROR_TTL_SECONDS);
  }
  return [];
}

async function holdOff(imageId: number, seconds: number) {
  await Promise.all([
    redis.set(failedKey(imageId), '1', { EX: seconds }),
    redis.del(runningKey(imageId)),
  ]).catch(() => undefined);
}

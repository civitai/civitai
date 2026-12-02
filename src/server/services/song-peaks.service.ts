import type { WorkflowTemplate } from '@civitai/orchestration-client';
import { randomUUID } from 'crypto';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { buildAudioPeaksStep, readMeasuredPeaks } from '~/server/services/audio-scan/song-peaks';
import { getVisibleSongIds } from '~/server/services/image-visibility.service';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { submitWorkflowWithRetry } from '~/server/services/orchestrator/workflows';
import { withDistributedLock } from '~/server/utils/distributed-lock';
import { throwAuthorizationError } from '~/server/utils/errorHandling';
import { isAllowedImageScanUrl, normalizeImageScanUrl } from '~/server/utils/image-scan-url';
import { SONGS_UNAVAILABLE_MESSAGE } from '~/shared/form-graph/generation/audio/song-metadata';
import { MediaType } from '~/shared/utils/prisma/enums';

const LOG_NAME = 'song-peaks';
// The orchestrator measures a song in about a second; past this the viewer decodes it instead.
const WAIT_SECONDS = 20;

type SongPeaksViewer = Parameters<typeof getVisibleSongIds>[0]['viewer'];

/**
 * A song's waveform peaks (0-255 each), measured by the orchestrator the first time any viewer asks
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
  if (!visible.has(id)) return [];

  const song = await dbRead.image.findUnique({
    where: { id },
    select: { url: true, type: true, track: { select: { peaks: true } } },
  });
  if (!song || song.type !== MediaType.audio) return [];
  if (song.track?.peaks.length) return song.track.peaks;
  if (!isAllowedImageScanUrl(song.url)) return [];

  // One measurement per song at a time; the other viewers decode it themselves meanwhile.
  const measured = await withDistributedLock(
    { key: `song-peaks:${id}`, ttl: WAIT_SECONDS + 15, maxRetries: 0 },
    () => measureSongPeaks(id, song.url)
  );
  return measured ?? [];
}

async function measureSongPeaks(imageId: number, url: string): Promise<number[]> {
  const mediaUrl = getEdgeUrl(normalizeImageScanUrl(url), { type: 'audio' });
  const body: WorkflowTemplate = {
    externalId: randomUUID(),
    metadata: { imageId, purpose: 'songPeaks' },
    currencies: [],
    steps: [buildAudioPeaksStep(mediaUrl)],
  };
  try {
    const { data } = await submitWorkflowWithRetry(
      { client: internalOrchestratorClient, query: { wait: WAIT_SECONDS }, body },
      { perAttemptTimeoutMs: (WAIT_SECONDS + 10) * 1000 }
    );
    const measured = readMeasuredPeaks(data);
    if (measured.state !== 'measured') {
      // Still running past the wait is normal for a cold song; anything else is worth a look.
      if (measured.state === 'unusable')
        logToAxiom({
          type: 'warning',
          name: LOG_NAME,
          message: 'song peaks workflow returned no usable peaks',
          imageId,
          workflowId: data?.id,
          status: data?.status,
        });
      return [];
    }
    const { peaks } = measured;
    await dbWrite.track.upsert({
      where: { imageId },
      create: { imageId, peaks },
      update: { peaks },
    });
    return peaks;
  } catch (error) {
    logToAxiom({ type: 'error', name: LOG_NAME, imageId, error: safeError(error) });
    return [];
  }
}

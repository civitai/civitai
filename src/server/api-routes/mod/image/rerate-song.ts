import * as z from 'zod';
import { dbWrite } from '~/server/db/client';
import { imageId } from '~/server/schema/moderator/image';
import { rerateSong } from '~/server/services/image-scan-pipeline';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';
import { MediaType } from '~/shared/utils/prisma/enums';

/** Exported for its test: `rerate` is the scan pipeline's, which reads verdicts and signals the
 *  orchestrator. */
export async function rerateSongById(songId: number, rerate: (songId: number) => Promise<void>) {
  // primary: the lift that precedes this call just wrote the row
  const song = await dbWrite.image.findUnique({ where: { id: songId }, select: { type: true } });
  if (!song) throw throwNotFoundError('Image not found');
  if (song.type !== MediaType.audio) throw throwBadRequestError('Only a song can be re-rated.');
  await rerate(songId);
}

export default defineModeratorEndpoint('image.rerateSong', {
  summary: "Re-rate a song from its own scans: its lyrics verdicts and its cover's rating.",
  returns: '{ songId }',
  notes: [
    'The moderator app calls this after it lifts a block on a song: the lift resets the level to 0, and only the song rating can rate a song again.',
    'Only ever raises the level. A blocked, unreviewed or moderator-locked song is left as it is.',
  ],
  input: z.object({ songId: imageId }),
  async handler({ songId }) {
    await rerateSongById(songId, rerateSong);
    return { songId, affected: { imageIds: [songId] } };
  },
});

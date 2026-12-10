import { sql } from 'kysely';
import { dbRead } from './db';
import type { SessionUser } from '@civitai/auth';
import { captionTagMetadata } from '$lib/training-captions';
import {
  TRAINING_TAGS_VIEW,
  trainingTagsView,
  type TrainingTagsResponse,
} from '$lib/training-tags-view';
import { mayViewCaptions, readCaptionsAfterGate } from './training-captions.service';

/** One model file's training tags, or null when there is no such file of a model type. `pg_column_size` reads the stored
 *  (possibly compressed) size without detoasting, so an oversized header is never fetched. A file whose
 *  metadata gives no tags falls back to its version's dataset captions. Metadata tags are caption text
 *  too, so both sources pass the captions gate first, and a refused version reads as a file with no
 *  header. */
export async function getTrainingTags(
  fileId: number,
  q: string,
  user: Pick<SessionUser, 'id' | 'roles'>,
  fetchFn: typeof fetch
): Promise<TrainingTagsResponse | null> {
  const file = await dbRead
    .selectFrom('ModelFile')
    .select('modelVersionId')
    .where('id', '=', fileId)
    .where('type', 'in', [...TRAINING_TAGS_VIEW.fileTypes])
    .executeTakeFirst();
  if (!file) return null;
  if (!(await mayViewCaptions(file.modelVersionId, user)))
    return { ...trainingTagsView(null, null), source: 'metadata' };

  const row = await dbRead
    .selectFrom('ModelFile')
    .select([
      sql<number | null>`pg_column_size("headerData")`.as('storedBytes'),
      sql<unknown>`CASE WHEN pg_column_size("headerData") <= ${TRAINING_TAGS_VIEW.maxStoredBytes} THEN "headerData" END`.as(
        'header'
      ),
    ])
    .where('id', '=', fileId)
    .where('type', 'in', [...TRAINING_TAGS_VIEW.fileTypes])
    .executeTakeFirst();
  if (!row) return null;
  const view = trainingTagsView(
    row.header,
    row.storedBytes == null ? null : Number(row.storedBytes),
    q
  );
  if (view.status === 'ok') return { ...view, source: 'metadata' };

  const captions = await readCaptionsAfterGate(file.modelVersionId, fetchFn);
  if (captions.status !== 'ok') return { ...view, source: 'metadata' };
  const fromCaptions = trainingTagsView(captionTagMetadata(captions.captions), 0, q);
  return fromCaptions.status === 'ok'
    ? {
        ...fromCaptions,
        truncated: fromCaptions.truncated || captions.truncated,
        source: 'captions',
      }
    : { ...view, source: 'metadata' };
}

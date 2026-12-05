import { sql } from 'kysely';
import { dbRead } from './db';
import {
  TRAINING_TAGS_VIEW,
  trainingTagsView,
  type TrainingTagsView,
} from '$lib/training-tags-view';

/** One file's training tags, or null when the file does not exist. `pg_column_size` reads the stored
 *  (possibly compressed) size without detoasting, so an oversized header is never fetched. */
export async function getTrainingTags(fileId: number, q: string): Promise<TrainingTagsView | null> {
  const row = await dbRead
    .selectFrom('ModelFile')
    .select([
      sql<number | null>`pg_column_size("headerData")`.as('storedBytes'),
      sql<unknown>`CASE WHEN pg_column_size("headerData") <= ${TRAINING_TAGS_VIEW.maxStoredBytes} THEN "headerData" END`.as(
        'header'
      ),
    ])
    .where('id', '=', fileId)
    .executeTakeFirst();
  if (!row) return null;
  return trainingTagsView(row.header, row.storedBytes == null ? null : Number(row.storedBytes), q);
}

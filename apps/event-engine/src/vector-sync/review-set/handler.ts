/**
 * The review vector set's CDC handler: which Image events can change the set. Image has no full
 * replica identity, so an update carries no old row; an event matters when the new row has the
 * flag, when it is a delete, or when the image already has a row.
 */
import { imageIdFromEvent } from '../consumer';
import { TABLE, reconcile, type Counts, type TxDb } from './set';

export const IMAGE_TOPIC = 'postgres.Image';

type ImageEvent = { op?: string; after?: { minor?: unknown } | null };

/** Splits a batch's events into ids that must be re-read and ids that matter only if already in the set. */
export function routeEvents(topic: string, values: unknown[]) {
  const check = new Set<number>();
  const ifPresent = new Set<number>();
  let events = 0;
  for (const value of values) {
    const id = imageIdFromEvent(topic, value);
    if (id === null) continue;
    events++;
    const event = value as ImageEvent;
    if (event.op === 'd' || event.after?.minor === true) check.add(id);
    else ifPresent.add(id);
  }
  for (const id of check) ifPresent.delete(id);
  return { check: [...check], ifPresent: [...ifPresent], events };
}

/** Applies one batch of Image events to the set. */
export async function handleImageEvents(
  db: TxDb,
  topic: string,
  values: unknown[]
): Promise<Counts> {
  const { check, ifPresent, events } = routeEvents(topic, values);
  if (ifPresent.length) {
    const { rows } = await db.query<{ imageId: number }>(
      `SELECT "imageId" FROM ${TABLE} WHERE "imageId" = ANY($1::int[])`,
      [ifPresent]
    );
    check.push(...rows.map((r) => r.imageId));
  }
  const counts = await reconcile(db, check);
  return { ...counts, events };
}

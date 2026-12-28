import type { ModelGallerySettingsSchema } from '~/server/schema/model.schema';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

type Row = {
  sfwOnly: boolean;
  minor: boolean;
  poi: boolean;
  gallerySettings: unknown;
} | null;

export class NotStuck extends Error {}

/** A model the repair may change: unflagged, with the PG/PG-13 level SFW-only stores. */
export const isStuck = (row: Row) =>
  !!row &&
  !row.sfwOnly &&
  !row.minor &&
  !row.poi &&
  (row.gallerySettings as ModelGallerySettingsSchema | null)?.level === sfwBrowsingLevelsFlag;

/** The write for a row re-read under the write's lock; throws `NotStuck` for one that has changed. */
export function repairedGallerySettings(row: Row) {
  if (!isStuck(row)) throw new NotStuck();
  const { level: _level, ...gallery } = row?.gallerySettings as ModelGallerySettingsSchema;
  return { gallerySettings: gallery };
}

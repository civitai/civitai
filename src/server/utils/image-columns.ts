import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { MediaType } from '~/shared/utils/prisma/enums';

/**
 * The `Image` columns a client-supplied image may set when a row is inserted. `id`, `postId`
 * and `index` are server-owned and deliberately absent: a write that needs them assigns them
 * explicitly from server state.
 */
export const CLIENT_IMAGE_COLUMNS = [
  'name',
  'url',
  'hash',
  'height',
  'width',
  'type',
  'mimeType',
  'sizeKB',
  'meta',
  'metadata',
] as const;

export type ClientImageColumn = (typeof CLIENT_IMAGE_COLUMNS)[number];

/**
 * Copies only the {@link CLIENT_IMAGE_COLUMNS} from `image`, so spreading the result into an
 * `Image` insert cannot carry a server-owned column. Keys that are absent or `undefined` stay
 * absent.
 */
export function pickClientImageColumns<T extends object>(
  image: T
): Pick<T, Extract<keyof T, ClientImageColumn>> {
  const picked: Record<string, unknown> = {};
  for (const column of CLIENT_IMAGE_COLUMNS) {
    const value = (image as Record<string, unknown>)[column];
    if (value !== undefined) picked[column] = value;
  }
  return picked as Pick<T, Extract<keyof T, ClientImageColumn>>;
}

/** The refusal for a song sent where only a picture or a video belongs (a cover, a profile picture). */
export const SONG_AS_IMAGE_MESSAGE = "A song can't be used as an image here.";

/** An image `type` that is never a song: every cover and profile-picture field takes this. */
export const stillMediaTypeSchema = z
  .enum(MediaType)
  .default(MediaType.image)
  // `: boolean` keeps the refine from narrowing the field's type to non-audio for every reader.
  .refine((type): boolean => type !== MediaType.audio, SONG_AS_IMAGE_MESSAGE);

/**
 * {@link pickClientImageColumns} for a cover or profile picture insert, refusing a song for every
 * caller: only `createImage` stores one, behind the music flag, and a row inserted here would skip it.
 */
export function pickClientStillImageColumns<T extends { type?: unknown }>(image: T) {
  if (image.type === MediaType.audio)
    throw new TRPCError({ code: 'BAD_REQUEST', message: SONG_AS_IMAGE_MESSAGE });
  return pickClientImageColumns(image);
}

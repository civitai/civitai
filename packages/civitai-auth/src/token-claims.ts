// What the hub that mints a token and the services that verify it must agree on about its claims.

/** A user's `sub`: a positive decimal id, no sign or leading zero. A service token's `sub` (its client id) never matches. */
export const USER_ID_SUB_RE = /^[1-9][0-9]{0,15}$/;

/** The largest image id (`Image.id` is int4). */
export const MAX_IMAGE_ID = 2147483647;

const IMAGE_ID_PARAM_RE = /^[1-9][0-9]{0,9}$/;

/** An `image_id` request parameter as a number, or null unless it is a decimal image id with no sign or leading zero. */
export function parseImageIdParam(value: unknown): number | null {
  if (typeof value !== 'string' || !IMAGE_ID_PARAM_RE.test(value)) return null;
  const id = Number(value);
  return id <= MAX_IMAGE_ID ? id : null;
}

/** Whether an `image_id` claim names one image. */
export function isImageIdClaim(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_IMAGE_ID;
}

/**
 * One run-page load's id, sent by the host on every block-token mint for that load and signed
 * into the token as `mountId` (`BlockTokenClaims.mountId`). A UUID from the host's own code; the
 * app's frame never sees the mint request, so it cannot choose it.
 */
const BLOCK_MOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isBlockMountId(value: unknown): value is string {
  return typeof value === 'string' && BLOCK_MOUNT_ID.test(value);
}

/**
 * Who may read the generation data (prompt, settings, resources) of an image, video or song.
 *
 * `generationDataRequiresLogin` (a dark Flipt flag) decides it: off, everyone may; on, signed-in
 * users only. The server procedures, `/api/generation/data`, the image page's prefetch and the
 * client all ask this one question of the same evaluated flags, so a viewer the server would serve
 * never sees the sign-in prompt, and one it would refuse never sends the request.
 */

type GenerationDataFlags = { generationDataRequiresLogin?: boolean } | null | undefined;

/** The generation-data query types that read a media item's own generation data. */
export const MEDIA_GENERATION_DATA_TYPES = ['image', 'video', 'audio'] as const;

export function isMediaGenerationDataType(type: string) {
  return (MEDIA_GENERATION_DATA_TYPES as readonly string[]).includes(type);
}

/**
 * True while `generationDataRequiresLogin` is on, for an evaluated flag set. The client also reads
 * the key directly: FeatureFlagsProvider.tsx copies it into `generation-data-login-flag`, which
 * generation-graph.store.ts reads.
 */
export function generationDataGateActive(features: GenerationDataFlags) {
  return features?.generationDataRequiresLogin === true;
}

/** True when this viewer must sign in before reading a media item's generation data. */
export function generationDataSignInRequired({
  signedIn,
  features,
}: {
  signedIn: boolean;
  features: GenerationDataFlags;
}) {
  return !signedIn && generationDataGateActive(features);
}

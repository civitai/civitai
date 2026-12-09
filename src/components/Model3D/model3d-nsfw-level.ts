/**
 * The level a 3D model's thumbnail is shielded and blurred at: the stricter of the model's and its
 * thumbnail's. The thumbnail Image may not be scanned yet while `Model3D.nsfwLevel` is already set,
 * so reading either one alone can show a rated model unblurred.
 */
export function getModel3DEffectiveNsfwLevel({
  nsfwLevel,
  thumbnailImage,
}: {
  nsfwLevel?: number | null;
  thumbnailImage?: { nsfwLevel?: number | null } | null;
}) {
  return Math.max(thumbnailImage?.nsfwLevel ?? 0, nsfwLevel ?? 0);
}

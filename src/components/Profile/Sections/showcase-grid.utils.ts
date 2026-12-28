// The geometric mean of a portrait card (7:9) and a two-column tile (about 14:9): past it, a
// two-column tile crops less of the image than a portrait card does.
const WIDE_IMAGE_RATIO = Math.sqrt((7 / 9) * (14 / 9));

export function isWideShowcaseImage(image: { width?: number | null; height?: number | null }) {
  return !!image.width && !!image.height && image.width / image.height > WIDE_IMAGE_RATIO;
}

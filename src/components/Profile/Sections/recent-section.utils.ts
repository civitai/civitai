// Image and article tile ratios sum to this, so a narrower image hands its width to the
// article and the row stays near the height of a 2.2:1 image beside a 1.1:1 article.
const RECENT_ROW_RATIO = 3.3;
// The article stacks full width on mobile, where a wider ratio is a thin strip.
const MAX_ARTICLE_RATIO = 2;
const MAX_IMAGE_RATIO = 2.2;
// Taller than 9:16 is cropped rather than letting the tile shrink to a sliver.
const MIN_IMAGE_RATIO = 9 / 16;
const LANDSCAPE_MEDIA_WIDTH = 1080;
const MIN_MEDIA_WIDTH = 450;

export function getRecentTileLayout(image: { width?: number | null; height?: number | null }) {
  const sourceRatio = image.width && image.height ? image.width / image.height : MAX_IMAGE_RATIO;
  const imageRatio = Math.min(MAX_IMAGE_RATIO, Math.max(MIN_IMAGE_RATIO, sourceRatio));
  const articleRatio = Math.min(MAX_ARTICLE_RATIO, RECENT_ROW_RATIO - imageRatio);

  return {
    imageRatio,
    articleRatio,
    // Columns in proportion to the ratios give both tiles the same height.
    columns: `${imageRatio}fr ${articleRatio}fr`,
    mediaWidth: Math.max(
      MIN_MEDIA_WIDTH,
      Math.round((LANDSCAPE_MEDIA_WIDTH * imageRatio) / MAX_IMAGE_RATIO)
    ),
  };
}

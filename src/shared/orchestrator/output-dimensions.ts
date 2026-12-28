/**
 * An output's display size as read from the request's params, for an output whose blob doesn't
 * carry its own. The server sizes listed outputs with this (`formatStepOutputs`), and the queue
 * card sizes the tiles it reserves for outputs not listed yet with it too, so a reserved tile is
 * the size of the output that later takes its place.
 *
 * Tried in order, the first giving both a width and a height wins: the upscaled size, the
 * per-image target size (`index`, else the first), the requested size, the aspect ratio (the
 * params', else the step input's), the source image's size.
 */
export function outputDimensionsFromParams(
  params: Record<string, unknown>,
  { stepInput, index = 0 }: { stepInput?: { aspectRatio?: unknown } | null; index?: number } = {}
): { width: number; height: number } | undefined {
  const both = (width: unknown, height: unknown) =>
    width && height ? { width: width as number, height: height as number } : undefined;

  const upscaled = both(params.upscaleWidth, params.upscaleHeight);
  if (upscaled) return upscaled;

  // Upscale workflows store per-image output sizes here.
  const targetDims = params.targetDimensions as
    | Array<{ width?: number; height?: number }>
    | undefined;
  const target = targetDims?.[index] ?? targetDims?.[0];
  const targeted = both(target?.width, target?.height);
  if (targeted) return targeted;

  // The input image's size for img2img, or the aspect ratio's target size for txt2img.
  const requested = both(params.width, params.height);
  if (requested) return requested;

  // videoGen steps keep the aspect ratio on the step input, not the metadata params.
  const aspectRatio = params.aspectRatio ?? stepInput?.aspectRatio;
  if (aspectRatio && typeof aspectRatio === 'object') {
    const ar = aspectRatio as { width?: number; height?: number };
    const sized = both(ar.width, ar.height);
    if (sized) return sized;
  } else if (typeof aspectRatio === 'string') {
    // "w:h" is a ratio, not a size: scaled so the larger side is 512.
    const [w, h] = aspectRatio.split(':').map(Number);
    if (w > 0 && h > 0) {
      const scale = 512 / Math.max(w, h);
      const sized = both(Math.round(w * scale), Math.round(h * scale));
      if (sized) return sized;
    }
  }

  const sourceImage = (params.sourceImage ?? (params.images as unknown[])?.[0]) as
    | { width?: number; height?: number }
    | undefined;
  return both(sourceImage?.width, sourceImage?.height);
}

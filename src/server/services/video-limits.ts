import { constants } from '~/server/common/constants';
import { probeVideoDimensions, type VideoDimensions } from '~/server/services/video-dimensions';

export type StagedVideoCheck =
  | { ok: true; width: number; height: number; duration: number }
  /** `unverified`: the dimensions or duration could not be read. `limits`: they are over a limit. */
  | { ok: false; reason: 'unverified' | 'limits' };

/** The browser upload's video limits (`constants.mediaUpload`), on dimensions already read. */
export function checkVideoLimits(dims: Partial<VideoDimensions> | null): StagedVideoCheck {
  if (!dims || !dims.width || !dims.height || !dims.duration)
    return { ok: false, reason: 'unverified' };
  const { maxVideoDurationSeconds, maxVideoDimension } = constants.mediaUpload;
  if (
    dims.duration > maxVideoDurationSeconds ||
    dims.width > maxVideoDimension ||
    dims.height > maxVideoDimension
  )
    return { ok: false, reason: 'limits' };
  return { ok: true, width: dims.width, height: dims.height, duration: dims.duration };
}

/**
 * Checks a video a server path has put in the image store against the upload limits. `known`
 * dimensions (all three) are checked as given; otherwise the stored object is probed. The caller
 * deletes the object when this refuses.
 */
export async function checkStagedVideoLimits(
  key: string,
  known?: Partial<VideoDimensions>
): Promise<StagedVideoCheck> {
  if (known?.width && known.height && known.duration) return checkVideoLimits(known);
  return checkVideoLimits(await probeVideoDimensions(key));
}

export function videoLimitsMessage() {
  const { maxVideoDurationSeconds, maxVideoDimension } = constants.mediaUpload;
  return `Videos must be at most ${maxVideoDurationSeconds} seconds and ${maxVideoDimension}px.`;
}

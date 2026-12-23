/**
 * Logical media type of a step's output, independent of the blob container format. An audio step
 * emits an AudioBlob, or a VideoBlob when a cover image is bundled in; both are 'audio'.
 */
export function stepMediaType($type: string | undefined): 'image' | 'video' | 'audio' {
  switch ($type) {
    case 'videoGen':
    case 'videoUpscaler':
    case 'videoEnhancement':
    case 'videoInterpolation':
    // preprocessVideo emits a VideoBlob.
    case 'preprocessVideo':
      return 'video';
    case 'aceStepAudio':
    case 'miniMaxMusic3':
    case 'yuE2':
    case 'soniloAudioGen':
    case 'seedAudioGen':
      return 'audio';
    default:
      return 'image';
  }
}

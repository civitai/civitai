import { describe, expect, it } from 'vitest';
import { constants } from '~/server/common/constants';
import { checkVideoLimits } from '~/server/services/video-limits';

const { maxVideoDurationSeconds, maxVideoDimension } = constants.mediaUpload;

// Pins the upload video limits the generator-to-post copy shares with uploads (#10772).
describe('checkVideoLimits', () => {
  it('passes a video within every limit, at the limits', () => {
    expect(
      checkVideoLimits({
        width: maxVideoDimension,
        height: 720,
        duration: maxVideoDurationSeconds,
      })
    ).toEqual({
      ok: true,
      width: maxVideoDimension,
      height: 720,
      duration: maxVideoDurationSeconds,
    });
  });

  it.each([
    ['too long', { width: 1280, height: 720, duration: maxVideoDurationSeconds + 1 }],
    ['too wide', { width: maxVideoDimension + 1, height: 720, duration: 5 }],
    ['too tall', { width: 720, height: maxVideoDimension + 1, duration: 5 }],
  ])('refuses a video %s', (_, dims) => {
    expect(checkVideoLimits(dims)).toEqual({ ok: false, reason: 'limits' });
  });

  // A video whose duration is unknown must not skip the duration limit.
  it.each([
    ['no probe result', null],
    ['no duration', { width: 1280, height: 720 }],
    ['a zero duration', { width: 1280, height: 720, duration: 0 }],
  ])('calls a video with %s unverified', (_, dims) => {
    expect(checkVideoLimits(dims)).toEqual({ ok: false, reason: 'unverified' });
  });
});

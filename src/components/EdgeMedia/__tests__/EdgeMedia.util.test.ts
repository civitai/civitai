import { describe, expect, it } from 'vitest';
import {
  getSkipValue,
  shouldAnimateByDefault,
  shouldDisplayHtmlControls,
} from '~/components/EdgeMedia/EdgeMedia.util';
import { MediaType } from '~/shared/utils/prisma/enums';

const video = (duration: number) => ({
  type: MediaType.video,
  metadata: { width: 1280, height: 720, duration },
});

// The 60 s autoplay limit is a product decision (civitai/civitai#11148).
describe('video autoplay length', () => {
  it('autoplays a 60-second video like a short clip', () => {
    expect(shouldAnimateByDefault(video(60))).toBe(true);
    expect(getSkipValue(video(60))).toBeUndefined();
    expect(shouldDisplayHtmlControls(video(60))).toBe(false);
  });

  it('shows a longer video as a still with player controls', () => {
    expect(shouldAnimateByDefault(video(61))).toBe(false);
    expect(getSkipValue(video(61))).toBe(4);
    expect(shouldDisplayHtmlControls(video(61))).toBe(true);
  });
});

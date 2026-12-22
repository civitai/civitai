import { describe, expect, test } from 'vitest';
import { musicFeedColumns } from '~/components/Music/song-card.constants';

// The /models container: n model columns of 320 with 16px gaps.
const modelsWidth = (columns: number) => columns * 320 + (columns - 1) * 16;
const filled = ({ count, width }: { count: number; width: number }) =>
  count * width + (count - 1) * 16;

describe('the /music song columns', () => {
  test('fill the /models width at 1440 and 2560, close to the 213px design', () => {
    expect(musicFeedColumns(modelsWidth(4))).toEqual({ count: 6, width: 208 });
    expect(musicFeedColumns(modelsWidth(7))).toEqual({ count: 10, width: 219 });
  });

  test('never overflow the width, and leave under a pixel per column spare', () => {
    for (let columns = 2; columns <= 7; columns++) {
      const width = modelsWidth(columns);
      const fit = musicFeedColumns(width);
      expect(filled(fit)).toBeLessThanOrEqual(width);
      expect(width - filled(fit)).toBeLessThan(fit.count);
    }
  });
});

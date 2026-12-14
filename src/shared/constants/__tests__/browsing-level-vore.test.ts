import { describe, expect, it } from 'vitest';
import { browsingLevelDescriptions as sharedDescriptions } from '@civitai/shared';
import {
  browsingLevelDescriptions,
  browsingLevelReasons,
} from '~/shared/constants/browsingLevel.constants';
import { NsfwLevel } from '~/server/common/enums';

// Vore is rated R at minimum; it only goes higher when nudity, sex or gore is shown, under those
// rules. The main app and @civitai/shared (read by the Knights app) each carry the descriptions.
const mentionsVore = (text: string) => /\bvore\b/i.test(text);

describe('vore rating guidance', () => {
  it.each([
    ['main app', browsingLevelDescriptions],
    ['@civitai/shared', sharedDescriptions],
  ])('%s descriptions list vore under R, not X or XXX', (_, descriptions) => {
    expect(mentionsVore(descriptions[NsfwLevel.R])).toBe(true);
    expect(mentionsVore(descriptions[NsfwLevel.X])).toBe(false);
    expect(mentionsVore(descriptions[NsfwLevel.XXX])).toBe(false);
  });

  it('reasons list vore under R, not X or XXX', () => {
    expect(browsingLevelReasons[NsfwLevel.R].some(mentionsVore)).toBe(true);
    expect(browsingLevelReasons[NsfwLevel.X].some(mentionsVore)).toBe(false);
    expect(browsingLevelReasons[NsfwLevel.XXX].some(mentionsVore)).toBe(false);
  });
});

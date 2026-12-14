import { describe, expect, it } from 'vitest';
import {
  browsingLevelDescriptions as sharedDescriptions,
  browsingLevelExamples as sharedExamples,
} from '@civitai/shared';
import {
  browsingLevelDescriptions,
  browsingLevelExamples,
  browsingLevelReasons,
} from '~/shared/constants/browsingLevel.constants';
import { NsfwLevel } from '~/server/common/enums';

// Vore is rated R at minimum; it only goes higher when nudity, sex or gore is shown, under those
// rules. The level lines are short, so the rule lives in each level's examples.
const mentionsVore = (text: string) => /\bvore\b/i.test(text);

describe('vore rating guidance', () => {
  it.each([
    ['main app', browsingLevelExamples],
    ['@civitai/shared', sharedExamples],
  ])('%s examples list vore under R, not X or XXX', (_, examples) => {
    expect(examples[NsfwLevel.R].some(mentionsVore)).toBe(true);
    expect(examples[NsfwLevel.X].some(mentionsVore)).toBe(false);
    expect(examples[NsfwLevel.XXX].some(mentionsVore)).toBe(false);
  });

  it.each([
    ['main app', browsingLevelDescriptions],
    ['@civitai/shared', sharedDescriptions],
  ])('%s descriptions never place vore at X or XXX', (_, descriptions) => {
    expect(mentionsVore(descriptions[NsfwLevel.X])).toBe(false);
    expect(mentionsVore(descriptions[NsfwLevel.XXX])).toBe(false);
  });

  it('reasons list vore under R, not X or XXX', () => {
    expect(browsingLevelReasons[NsfwLevel.R].some(mentionsVore)).toBe(true);
    expect(browsingLevelReasons[NsfwLevel.X].some(mentionsVore)).toBe(false);
    expect(browsingLevelReasons[NsfwLevel.XXX].some(mentionsVore)).toBe(false);
  });

  it('main app shows the same level text as @civitai/shared', () => {
    expect(browsingLevelDescriptions).toEqual(sharedDescriptions);
    expect(browsingLevelExamples).toEqual(sharedExamples);
  });
});

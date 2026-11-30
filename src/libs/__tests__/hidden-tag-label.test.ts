import { describe, expect, it } from 'vitest';
import { moderationDisplayNames } from '~/libs/moderation';
import { hiddenTagLabel } from '~/libs/tags';

describe('hiddenTagLabel', () => {
  // The hidden-tag pickers resolve the chosen option by this label, so two tags sharing one would
  // hide whichever comes first.
  it('gives every moderation tag a label of its own', () => {
    const names = Object.keys(moderationDisplayNames);
    expect(new Set(names.map(hiddenTagLabel)).size).toBe(names.length);
  });

  it('marks a moderation tag and leaves any other tag its own name', () => {
    expect(hiddenTagLabel('graphic male nudity')).toBe('explicit male nudity · moderation');
    expect(hiddenTagLabel('explicit male nudity')).toBe('explicit male nudity');
  });
});

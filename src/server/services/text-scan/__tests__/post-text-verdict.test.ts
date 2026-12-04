import { describe, expect, it } from 'vitest';
import { postScannedTextChanged } from '~/server/services/text-scan/post-text-verdict';

/** Which edits must stop the old verdict vouching for the post's text. */
describe('postScannedTextChanged', () => {
  const before = { title: 'Hello', detail: '<p>hi @bob</p>' };

  it('is true when the title or the detail text changes', () => {
    expect(postScannedTextChanged(before, { ...before, title: 'Bye' })).toBe(true);
    expect(postScannedTextChanged(before, { ...before, detail: '<p>hi @eve</p>' })).toBe(true);
  });

  // The scan trims each field, so the rescan would hash the same text and leave the row Pending.
  it('is false for markup or surrounding whitespace only', () => {
    expect(postScannedTextChanged(before, { ...before, detail: '<div>hi @bob</div>' })).toBe(false);
    expect(postScannedTextChanged(before, { ...before, title: '  Hello ' })).toBe(false);
  });

  // The rescan's too-short path clears the old verdict only while it is still Succeeded.
  it('is false when the edit empties both fields', () => {
    expect(postScannedTextChanged(before, { title: null, detail: null })).toBe(false);
    expect(postScannedTextChanged(before, { title: ' ', detail: '<p></p>' })).toBe(false);
  });
});

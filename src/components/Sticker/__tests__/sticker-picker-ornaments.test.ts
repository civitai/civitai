import { describe, expect, it } from 'vitest';
import { isOfferedInPicker } from '../sticker.util';

describe('isOfferedInPicker', () => {
  it('hides a Tree Farm ornament from every ordinary picker', () => {
    expect(isOfferedInPicker({ ornament: true }, false)).toBe(false);
  });
  it('offers it in tree mode', () => {
    expect(isOfferedInPicker({ ornament: true }, true)).toBe(true);
  });
  it('never touches an ordinary sticker, in either mode', () => {
    expect(isOfferedInPicker({}, false)).toBe(true);
    expect(isOfferedInPicker({ ornament: false }, false)).toBe(true);
    expect(isOfferedInPicker({}, true)).toBe(true);
  });
});

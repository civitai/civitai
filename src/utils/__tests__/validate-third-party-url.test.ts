import { describe, expect, it } from 'vitest';
import { validateThirdPartyUrl } from '~/utils/string-helpers';

describe('validateThirdPartyUrl', () => {
  it('accepts links to every one of our own domains', () => {
    expect(validateThirdPartyUrl('https://civitai.com/posts/33006587')).toBe(true);
    expect(validateThirdPartyUrl('https://civitai.red/posts/33006587')).toBe(true);
    expect(validateThirdPartyUrl('https://www.civitai.red/posts/33006587')).toBe(true);
    expect(validateThirdPartyUrl('https://civitaired.com/posts/33006587')).toBe(true);
    expect(validateThirdPartyUrl('https://civitai.green/posts/33006587')).toBe(true);
  });

  it('still refuses a domain that is not on the list', () => {
    expect(validateThirdPartyUrl('https://civitai.example/posts/1')).toBe(false);
    expect(validateThirdPartyUrl('https://evil-civitai.red/posts/1')).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { isThisAiFootnote } from '~/utils/is-this-ai-copy';

describe('isThisAiFootnote', () => {
  it('tells a signed-out visitor to sign in once the watermark check is on', () => {
    const text = isThisAiFootnote({ signedIn: false, watermarkFlag: true });
    expect(text).toContain("Sign in to check a file for Civitai's invisible watermark.");
    expect(text).toContain('Content Credentials can be checked without an account.');
    expect(text).not.toContain("once it's live");
  });

  it('keeps the "once it\'s live" line while the flag is off, signed in or not', () => {
    for (const signedIn of [true, false]) {
      const text = isThisAiFootnote({ signedIn, watermarkFlag: false });
      expect(text).toContain("once it's live");
      expect(text).not.toContain('Sign in');
    }
  });

  it('tells a signed-in user where the file goes when the check is on', () => {
    const text = isThisAiFootnote({ signedIn: true, watermarkFlag: true });
    expect(text).toContain('kept for at least 30 days');
    expect(text).not.toContain("once it's live");
  });
});

import { describe, expect, it } from 'vitest';
import { isThisAiFootnote, WATERMARK_COVERAGE_NOTE, WATERMARK_LEAD } from '~/utils/is-this-ai-copy';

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

describe('watermark coverage copy', () => {
  it('names the formats the check reads in the opening line', () => {
    expect(WATERMARK_LEAD).toBe(
      "We also look for Civitai's invisible watermark, in JPEG, PNG and WebP images, MP4 video and MP3 audio."
    );
  });

  it('carries the approved coverage note, sentence for sentence', () => {
    expect(WATERMARK_COVERAGE_NOTE.join('\n')).toBe(
      [
        'Our invisible watermark goes on the images, video and audio made with the Civitai generator, with the exceptions below.',
        "We don't add it on top of results from partner models: we leave the partner's image, video or audio as they made it. Those carry Content Credentials where available, plus any watermark the partner applies.",
        "Background removal doesn't add our watermark. A cutout of an image that already had it usually keeps it; a cutout of your own photo won't have one.",
        "Image-to-SVG and 3D model results aren't watermarked either: those formats can't carry our watermark yet.",
        "In those cases, a missing Civitai watermark doesn't mean the file wasn't made on Civitai.",
      ].join('\n')
    );
  });

  it('says a missing watermark is not proof, as its last line', () => {
    expect(WATERMARK_COVERAGE_NOTE.at(-1)).toContain(
      "doesn't mean the file wasn't made on Civitai"
    );
  });
});

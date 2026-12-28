const NO_CREDENTIALS =
  "No credentials doesn't mean an image isn't AI: most sites remove them when they resize or re-save a file.";

/**
 * The note under the "Is this AI?" drop zone. Three cases, because the watermark check is behind a
 * flag AND needs a signed-in user: a signed-out visitor must not be told the check is still coming
 * once it is on, and nobody may be told to sign in for it while the flag is off.
 */
export function isThisAiFootnote({
  signedIn,
  watermarkFlag,
}: {
  signedIn: boolean;
  watermarkFlag: boolean;
}): string {
  if (watermarkFlag && signedIn)
    return 'To check for our watermark, we upload your file to our generation storage, where it is kept for at least 30 days.';
  if (watermarkFlag)
    return `${NO_CREDENTIALS} Sign in to check a file for Civitai's invisible watermark. Content Credentials can be checked without an account.`;
  return `${NO_CREDENTIALS} We're adding an invisible watermark to everything made on Civitai that survives this, and this page will check for it once it's live.`;
}

/** The check page's opening line about the watermark, shown to those the check runs for. */
export const WATERMARK_LEAD =
  "We also look for Civitai's invisible watermark, in JPEG, PNG and WebP images, MP4 video and MP3 audio.";

/**
 * What the watermark covers, one paragraph per entry. The wording is approved text: change a
 * sentence only with a new approval, not in review.
 */
export const WATERMARK_COVERAGE_NOTE = [
  'Our invisible watermark goes on the images, video and audio made with the Civitai generator, with the exceptions below.',
  "We don't add it on top of results from partner models: we leave the partner's image, video or audio as they made it. Those carry Content Credentials where available, plus any watermark the partner applies.",
  "Background removal doesn't add our watermark. A cutout of an image that already had it usually keeps it; a cutout of your own photo won't have one.",
  "Image-to-SVG and 3D model results aren't watermarked either: those formats can't carry our watermark yet.",
  "In those cases, a missing Civitai watermark doesn't mean the file wasn't made on Civitai.",
] as const;

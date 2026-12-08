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

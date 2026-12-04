/**
 * Why an article's safety scan could not finish, in the words its owner is shown. A missing image
 * never hides an article by itself, so it is only noted beside a failure.
 */
export function articleIngestionErrorReason({
  errorImages,
  missingImages,
  textError,
}: {
  errorImages: number;
  missingImages: number;
  textError: boolean;
}): string | null {
  const parts: string[] = [];
  if (errorImages) parts.push(`${errorImages} image(s) could not be scanned`);
  if (textError) parts.push('the text check could not finish');
  if (!parts.length) return null;
  const failed = parts.join(' and ');
  return missingImages
    ? `${failed}. ${missingImages} image(s) could not be found and are left out of the article`
    : failed;
}

/**
 * The owner's sidebar notice for an article at ingestion Error. `reason` is undefined while the scan
 * status is unknown, and null when nothing failed outright: an image held for a moderator, which the
 * owner is not told about. Rescanning is offered only when an image is known to have failed.
 */
export function ingestionErrorNotice({
  reason,
  retrying,
  imagesFailed,
}: {
  reason: string | null | undefined;
  retrying: boolean;
  imagesFailed: boolean;
}): string {
  if (reason === null)
    return 'This article is hidden from the public until its safety review is complete.';
  const rescan = 'rescan the affected images, or replace them';
  const retry = retrying
    ? `We retry automatically over the next few days${
        imagesFailed ? `; you can also ${rescan}` : ''
      }.`
    : imagesFailed
    ? `You can ${rescan}.`
    : 'Contact support if it stays hidden.';
  return `This article is hidden from the public because its safety scan could not finish${
    reason ? `: ${reason}` : ''
  }. ${retry}`;
}

/**
 * The owner's sidebar notice for an article at ingestion Blocked, which a blocked image or a blocked
 * text verdict each cause. Both are undefined while the scan status is unknown.
 */
export function ingestionBlockedNotice({
  blockedImages,
  textBlocked,
}: {
  blockedImages: number | undefined;
  textBlocked: boolean | undefined;
}): string {
  const what =
    blockedImages && textBlocked
      ? "This article's text and one or more of its images were"
      : blockedImages
      ? 'One or more images were'
      : textBlocked
      ? "This article's text was"
      : "Some of this article's content was";
  return `${what} blocked by our content policy, so the article stays hidden from the public until the issue is resolved.`;
}

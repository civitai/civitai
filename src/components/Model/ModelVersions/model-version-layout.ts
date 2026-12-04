export type ModelVersionActionBranch = 'request-review' | 'publish-pending' | 'default';

export type ModelVersionActionLayout = {
  branch: ModelVersionActionBranch;
  showDownloadSection: boolean;
};

/**
 * The action column renders exactly one of three branches. Download availability is deliberately
 * NOT derived from that branch: it used to live inside the `default` branch's JSX, so an
 * owner-or-moderator reviewing an unpublished model — routed to `publish-pending` — silently lost
 * every download control on the models they most need the file for.
 */
export function getModelVersionActionLayout({
  showRequestReview,
  showPublishButton,
  hideDownload,
  isComponentOnlyModel,
  hasVisibleFiles,
}: {
  showRequestReview: boolean;
  showPublishButton: boolean;
  hideDownload: boolean;
  isComponentOnlyModel: boolean;
  hasVisibleFiles: boolean;
}): ModelVersionActionLayout {
  const branch: ModelVersionActionBranch = showRequestReview
    ? 'request-review'
    : showPublishButton
    ? 'publish-pending'
    : 'default';

  return {
    branch,
    // `request-review` is the one branch that stays a lone button: it is shown only to a non-moderator
    // owner of TOS-violating content, where the actionable next step is the appeal, not the file.
    showDownloadSection:
      branch !== 'request-review' && !hideDownload && !isComponentOnlyModel && hasVisibleFiles,
  };
}

/** A review already pending (a Model rules hold sets `needsReview`) needs no request from the owner. */
export function showRequestReviewFor({
  isOwner,
  isModerator,
  violation,
  underReview,
}: {
  isOwner: boolean;
  isModerator: boolean;
  violation: boolean;
  underReview: boolean;
}): boolean {
  return isOwner && !isModerator && violation && !underReview;
}

export type GenerationOnlyNotice = 'owner' | 'moderator' | 'viewer' | 'locked';

/**
 * Whether the download section is hidden, and which Generation-Only notice to show. `isDownloadable`
 * already applies the usage-control rule per viewer, so `downloadsDisabled` only picks the notice.
 * A weights lock hides it from everyone; the owner and moderators are told why.
 */
export function getDownloadAvailability({
  isDownloadable,
  downloadsDisabled,
  isOwner,
  isModerator = false,
  weightsLocked = false,
}: {
  isDownloadable: boolean;
  downloadsDisabled: boolean;
  isOwner: boolean;
  isModerator?: boolean;
  weightsLocked?: boolean;
}): { hideDownload: boolean; notice: GenerationOnlyNotice | null } {
  if (weightsLocked)
    return {
      hideDownload: true,
      notice: isOwner || isModerator ? 'locked' : downloadsDisabled ? 'viewer' : null,
    };
  const hideDownload = !isDownloadable;
  if (!downloadsDisabled) return { hideDownload, notice: null };
  return { hideDownload, notice: isDownloadable ? (isOwner ? 'owner' : 'moderator') : 'viewer' };
}

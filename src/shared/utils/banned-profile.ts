/**
 * banned-profile policy (#11725): a banned account's profile banner, bio, location, About text,
 * cover image and creator announcements are hidden from everyone but the owner and moderators.
 * Pinned items, showcase sections and the profile theme stay visible.
 */
export const seesBannedUserText = ({
  isOwner,
  isModerator,
}: {
  isOwner: boolean;
  isModerator?: boolean;
}) => isOwner || !!isModerator;

export const hideForBannedOwner = ({
  bannedAt,
  isOwner,
  isModerator,
}: {
  bannedAt?: Date | null;
  isOwner: boolean;
  isModerator?: boolean;
}) => !!bannedAt && !seesBannedUserText({ isOwner, isModerator });

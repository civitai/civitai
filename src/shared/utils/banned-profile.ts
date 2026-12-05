/** banned-profile policy. Who still sees a banned user's own words (profile text, About, announcements): them and moderators. */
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

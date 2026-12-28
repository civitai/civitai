/**
 * The profile picture a moderator's click on an avatar opens in image detail, or undefined when
 * the avatar keeps its profile link: the surface did not opt in, the viewer is not a moderator, the
 * user is deleted, or there is no picture. A picture hidden from the mod still counts: rating it is
 * the point.
 */
export function modPictureIdOf({
  modPictureLink,
  viewer,
  user,
}: {
  modPictureLink: boolean;
  viewer: { isModerator?: boolean } | null | undefined;
  user: { deletedAt?: Date | null; profilePicture?: { id?: number } | null };
}): number | undefined {
  if (!modPictureLink || !viewer?.isModerator || user.deletedAt) return undefined;
  return user.profilePicture?.id || undefined;
}

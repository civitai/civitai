import type { UserAvatarBaseProps } from '~/components/UserAvatar/UserAvatarBase';
import { UserAvatarBase } from '~/components/UserAvatar/UserAvatarBase';
import { UserHoverCard } from '~/components/UserAvatar/UserHoverCard';

export { UserProfileLink } from '~/components/UserAvatar/UserAvatarBase';

// The hover card renders a creator card, whose avatar is UserAvatarBase, not this file
// (docs/dev/import-cycles.md).
export function UserAvatar({
  withHoverCard = true,
  ...props
}: Omit<UserAvatarBaseProps, 'renderHoverCard'> & { withHoverCard?: boolean }) {
  return (
    <UserAvatarBase
      {...props}
      renderHoverCard={
        withHoverCard
          ? (content, user) => <UserHoverCard user={user}>{content}</UserHoverCard>
          : undefined
      }
    />
  );
}

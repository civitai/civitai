import clsx from 'clsx';
import { songBylineFit, songTextBright } from '~/components/Music/song-styles';
import { songCreatorHref } from '~/components/MusicPlayer/MusicPlayerParts';
import { NextLink } from '~/components/NextLink/NextLink';
import { TwCosmeticWrapper } from '~/components/TwCosmeticWrapper/TwCosmeticWrapper';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import type { ContentDecorationCosmetic } from '~/server/selectors/cosmetic.selector';
import type { EventDecorationData } from '~/shared/constants/event-decoration.constants';

// The Song Card's frame, title and byline, apart from its menu so the decoration pickers' preview
// can draw them without importing the menu that opens it.

export const SONG_CARD_TITLE = 'truncate text-[17px] font-bold leading-5';

/** The card's frame and surface, shared with the decoration pickers' preview. */
export function SongCardSurface({
  frame,
  eventDecoration,
  eventDecorationOn,
  cardWidth,
  height,
  children,
}: {
  frame:
    | (ContentDecorationCosmetic['data'] & { border?: string; borderWidth?: number })
    | undefined;
  eventDecoration?: EventDecorationData;
  eventDecorationOn?: { entityType: 'Image'; entityId: number };
  cardWidth?: number;
  height?: number;
  children: React.ReactNode;
}) {
  return (
    // The content frame wraps the card as on image cards: the wrapper takes the height and the
    // card fills it inside the frame.
    <TwCosmeticWrapper
      cosmetic={frame}
      eventDecoration={eventDecoration}
      eventDecorationOn={eventDecorationOn}
      cardWidth={cardWidth}
      style={frame && height !== undefined ? { height } : undefined}
    >
      {/* Pencil `AECSM`: the text sits on the card surface other cards use, under the cover. */}
      <div
        className={clsx(
          'relative flex flex-col overflow-hidden bg-gray-0 dark:bg-dark-6',
          // Framed, the corners follow the frame's inner edge, as an image card's do.
          frame ? 'rounded-md' : 'rounded-[14px]'
        )}
        style={frame || height === undefined ? undefined : { height }}
      >
        {children}
      </div>
    </TwCosmeticWrapper>
  );
}

/** The title line of a Song Card. */
export function SongCardTitle({ title }: { title: string }) {
  return <span className={clsx(SONG_CARD_TITLE, songTextBright)}>{title}</span>;
}

/** The creator's avatar, its decoration, the badge and the nameplate. */
export function SongCardByline({
  user,
  link = false,
}: {
  user?: NonNullable<React.ComponentProps<typeof UserAvatar>['user']> & {
    username?: string | null;
  };
  /** Link to the creator's music, not their profile. */
  link?: boolean;
}) {
  const avatar = <UserAvatar user={user} size="xs" avatarSize={24} withUsername badgeSize={16} />;
  // The row keeps its height with no creator, so every card's cover is the same size.
  return (
    <div className="flex h-6 min-w-0 shrink-0 items-center">
      {user?.username &&
        (link ? (
          <NextLink href={songCreatorHref(user.username)} className={songBylineFit}>
            {avatar}
          </NextLink>
        ) : (
          <div className={songBylineFit}>{avatar}</div>
        ))}
    </div>
  );
}

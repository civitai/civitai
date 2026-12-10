import { Text } from '@mantine/core';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import type { ReviewKind } from '~/components/CreatorShop/Review/review.constants';
import { decorationFrameStyle } from '~/components/UserAvatar/decoration-frame.util';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import type { CosmeticOffsets } from '~/server/schema/creator-shop.schema';
import { STICKER_SIZE } from '~/shared/utils/sticker-token';

export const avatarChoices = ['My avatar', 'Light', 'Dark', 'None'] as const;
export type AvatarChoice = (typeof avatarChoices)[number];

export function AvatarDisc({ choice, size }: { choice: AvatarChoice; size: number }) {
  const currentUser = useCurrentUser();
  if (choice === 'None') return <div style={{ width: size, height: size }} />;
  if (choice === 'My avatar' && currentUser?.image)
    return (
      <EdgeMedia
        src={currentUser.image}
        width={size * 2}
        type="image"
        alt=""
        className="block rounded-full object-cover"
        style={{ width: size, height: size }}
      />
    );
  return (
    <div
      className={clsx('rounded-full', choice === 'Light' ? 'bg-gray-3' : 'bg-dark-9')}
      style={{ width: size, height: size }}
    />
  );
}

/** An avatar with the frame drawn over it as the site draws it, at `size` px. */
export function FramedAvatar({
  artUrl,
  offsets,
  avatar,
  size,
  children,
}: {
  artUrl: string;
  offsets: CosmeticOffsets | null;
  avatar: AvatarChoice;
  size: number;
  children?: ReactNode;
}) {
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <AvatarDisc choice={avatar} size={size} />
      <EdgeMedia
        src={artUrl}
        width={Math.max(64, size * 2)}
        alt=""
        style={decorationFrameStyle(offsets ? { offsets } : null)}
      />
      {children}
    </div>
  );
}

const Surface = ({ light, children }: { light?: boolean; children: ReactNode }) => (
  <div
    className={clsx(
      'flex flex-col gap-2 rounded-lg px-3 py-2.5',
      light ? 'bg-white text-dark-7' : 'bg-dark-6 text-gray-2'
    )}
  >
    {children}
  </div>
);

const UsernameRow = ({ light, children }: { light?: boolean; children?: ReactNode }) => (
  <div className="flex items-center gap-2">
    <span
      className={clsx('size-[26px] shrink-0 rounded-full', light ? 'bg-gray-5' : 'bg-dark-3')}
    />
    <span className="text-[13px] font-semibold">username</span>
    {children}
  </div>
);

const sizeNotes: Partial<Record<ReviewKind, string>> = {
  badge: '24px beside a username, 60px on a creator card.',
  frame: '32px, and 60px on a creator card. The large preview is the profile size, 170px.',
  sticker: `${STICKER_SIZE.inline}px in a line of text, ${STICKER_SIZE.preview}px in a reply preview. Alone on a line it shows at ${STICKER_SIZE.jumbo}px: switch “Show” under the artwork.`,
};

/** The artwork at the sizes it is actually seen at, on a dark and a light page. */
export function AtRealSize({
  kind,
  artUrl,
  offsets,
  avatar,
}: {
  kind: ReviewKind;
  artUrl: string;
  offsets: CosmeticOffsets | null;
  avatar: AvatarChoice;
}) {
  const surfaces = [false, true].map((light) => {
    if (kind === 'badge')
      return (
        <Surface key={String(light)} light={light}>
          <UsernameRow light={light}>
            <EdgeMedia src={artUrl} width={48} alt="" className="size-6 object-contain" />
            <span className="flex-1" />
            <EdgeMedia src={artUrl} width={120} alt="" className="size-[60px] object-contain" />
          </UsernameRow>
        </Surface>
      );
    if (kind === 'frame')
      return (
        <Surface key={String(light)} light={light}>
          <div className="flex items-center justify-around py-4">
            {[32, 60].map((size) => (
              <FramedAvatar
                key={size}
                artUrl={artUrl}
                offsets={offsets}
                avatar={avatar}
                size={size}
              />
            ))}
          </div>
        </Surface>
      );
    return (
      <Surface key={String(light)} light={light}>
        <UsernameRow light={light} />
        <div className="flex items-center gap-1.5 text-sm">
          Love this one
          <EdgeMedia
            src={artUrl}
            height={STICKER_SIZE.inline * 2}
            alt=""
            className="object-contain"
            style={{
              height: STICKER_SIZE.inline,
              width: 'auto',
              maxWidth: STICKER_SIZE.inline * 2,
            }}
          />
        </div>
        <div
          className={clsx(
            'flex items-center gap-1.5 border-l-2 pl-2 text-xs',
            light ? 'border-gray-5 text-dark-3' : 'border-dark-3 text-dark-1'
          )}
        >
          Love this one
          <EdgeMedia
            src={artUrl}
            height={STICKER_SIZE.preview * 2}
            alt=""
            className="object-contain"
            style={{
              height: STICKER_SIZE.preview,
              width: 'auto',
              maxWidth: STICKER_SIZE.preview * 2,
            }}
          />
        </div>
      </Surface>
    );
  });

  return (
    <div className="flex w-[230px] shrink-0 flex-col gap-2 max-md:w-full">
      <Text fw={700}>At real size</Text>
      {surfaces}
      <Text size="xs" c="dimmed">
        {sizeNotes[kind]}
      </Text>
    </div>
  );
}

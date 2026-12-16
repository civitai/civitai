import { Text, UnstyledButton } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import clsx from 'clsx';
import type { ComponentProps, CSSProperties, ReactNode } from 'react';
import { CosmeticPreview } from '~/components/CosmeticShop/CosmeticPreview';
import { PackCoverTiles } from '~/components/CreatorShop/Pack/PackCoverTiles';
import {
  avatarChoices,
  FramedAvatar,
  type AvatarChoice,
} from '~/components/CreatorShop/Review/AtRealSize';
import type { ReviewKind } from '~/components/CreatorShop/Review/review.constants';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { GuideOutline } from '~/components/Profile/SidebarArtOutlines';
import { ViewerProfileSidebarPreview } from '~/components/Profile/ProfileSidebarPreview';
import { SidebarBackgroundPreview } from '~/components/Profile/SidebarBackgroundPreview';
import type { CosmeticOffsets } from '~/server/schema/creator-shop.schema';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';
import { STICKER_SIZE } from '~/shared/utils/sticker-token';

type PreviewCosmetic = ComponentProps<typeof CosmeticPreview>['cosmetic'];
export type PackMemberPreview = { cosmeticId: number; name: string; type: string; url?: string };

const grounds = {
  Dark: { background: 'var(--mantine-color-dark-8)' },
  Light: { background: 'var(--mantine-color-gray-1)' },
  Checker: {
    background:
      'repeating-conic-gradient(var(--mantine-color-dark-5) 0% 25%, var(--mantine-color-dark-7) 0% 50%) 50% / 24px 24px',
  },
} satisfies Record<string, CSSProperties>;
type Ground = keyof typeof grounds;
type View = 'context' | 'art';

const guideLabels: Partial<Record<ReviewKind, string>> = {
  badge: 'Hexagon template',
  frame: 'Avatar outline',
  sidebarBackground: 'Art and avatar outline',
};

const stageHeights: Partial<Record<ReviewKind, number>> = {
  frame: 270,
  profileBackground: 216,
  sidebarBackground: 364,
};

// Viewer conveniences, kept across items and visits.
export function useStagePrefs() {
  const [ground, setGround] = useLocalStorage<Ground>({
    key: 'creator-shop-review:ground',
    defaultValue: 'Dark',
  });
  const [guide, setGuide] = useLocalStorage<boolean>({
    key: 'creator-shop-review:guide',
    defaultValue: true,
  });
  const [avatar, setAvatar] = useLocalStorage<AvatarChoice>({
    key: 'creator-shop-review:avatar',
    defaultValue: 'My avatar',
  });
  const [view, setView] = useLocalStorage<View>({
    key: 'creator-shop-review:view',
    defaultValue: 'context',
  });
  return { ground, setGround, guide, setGuide, avatar, setAvatar, view, setView };
}
export type StagePrefs = ReturnType<typeof useStagePrefs>;

function Pill({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <UnstyledButton
      aria-pressed={on}
      onClick={onClick}
      className={clsx(
        'min-h-[30px] rounded-md border px-2.5 text-xs',
        on
          ? 'border-blue-6 bg-blue-1 text-blue-9 dark:bg-blue-9/30 dark:text-blue-2'
          : 'border-gray-3 dark:border-dark-4'
      )}
    >
      {children}
    </UnstyledButton>
  );
}

function HexagonGuide({ size }: { size: number }) {
  const points = '50,2 91.2,25.4 91.2,75.2 50,97.7 8.8,75.2 8.8,25.4';
  return (
    <svg
      aria-hidden
      viewBox="0 0 100 100"
      className="pointer-events-none absolute inset-0 overflow-visible"
      style={{ width: size, height: size }}
    >
      <polygon points={points} fill="none" className="stroke-black" strokeWidth={0.9} />
      <polygon
        points={points}
        fill="none"
        className="stroke-white"
        strokeWidth={0.5}
        strokeDasharray="2 1.5"
      />
    </svg>
  );
}

const AvatarOutline = () => <GuideOutline round className="-inset-px" />;

export function ReviewStage({
  kind,
  title,
  artUrl,
  cosmetic,
  offsets,
  coverUrl,
  coverTiles,
  members,
  pickedMember,
  onPickMember,
  prefs,
}: {
  kind: ReviewKind;
  title: string;
  artUrl: string | null;
  /** For the in-context previews, which draw the cosmetic as the site does. */
  cosmetic: PreviewCosmetic | null;
  offsets: CosmeticOffsets | null;
  coverUrl?: string;
  coverTiles?: string[];
  members?: PackMemberPreview[];
  pickedMember: number | null;
  onPickMember: (cosmeticId: number | null) => void;
  prefs: StagePrefs;
}) {
  const { ground, setGround, guide, setGuide, avatar, setAvatar, view, setView } = prefs;
  const picked = members?.find((m) => m.cosmeticId === pickedMember) ?? null;
  const sidebarData =
    kind === 'sidebarBackground'
      ? (cosmetic?.data as SidebarBackgroundCosmetic['data'] | undefined)
      : undefined;
  // A sidebar without cosmetic data shows bare art, which has nothing to outline.
  const guideLabel = kind === 'sidebarBackground' && !sidebarData ? undefined : guideLabels[kind];
  const views: [View, string][] | null =
    kind === 'sticker'
      ? [
          ['context', 'Enlarged'],
          ['art', `Alone on a line, ${STICKER_SIZE.jumbo}px`],
        ]
      : kind === 'profileBackground'
      ? [
          ['context', 'On a creator card'],
          ['art', 'Artwork only'],
        ]
      : kind === 'sidebarBackground'
      ? [
          ['context', 'On a profile'],
          ['art', 'Artwork only'],
        ]
      : null;

  let content: ReactNode = (
    <Text size="sm" c="dimmed">
      No artwork
    </Text>
  );
  if (kind === 'pack' || kind === 'mysteryPack') {
    const src = picked?.url ?? coverUrl;
    content = src ? (
      <EdgeMedia
        src={src}
        width={560}
        alt={picked?.name ?? 'Pack cover'}
        className="max-h-[256px] max-w-[280px] object-contain"
      />
    ) : (
      <PackCoverTiles tiles={coverTiles ?? []} size={240} fallbackIcon />
    );
  } else if (artUrl) {
    switch (kind) {
      case 'badge':
        content = (
          <div className="relative size-64">
            <EdgeMedia src={artUrl} width={512} alt={title} className="size-64 object-contain" />
            {guide && <HexagonGuide size={256} />}
          </div>
        );
        break;
      case 'frame':
        content = (
          <FramedAvatar artUrl={artUrl} offsets={offsets} avatar={avatar} size={170}>
            {guide && <AvatarOutline />}
          </FramedAvatar>
        );
        break;
      case 'profileBackground':
        content =
          view === 'art' || !cosmetic ? (
            <EdgeMedia
              src={artUrl}
              width={900}
              alt={title}
              className="block w-[450px] max-w-full"
            />
          ) : (
            <div className="w-[450px] max-w-full">
              <CosmeticPreview cosmetic={cosmetic} hideHeader />
            </div>
          );
        break;
      case 'sidebarBackground': {
        const data = sidebarData;
        content =
          view === 'art' || !data ? (
            <div className="w-80 max-w-full p-2">
              {data ? (
                <SidebarBackgroundPreview data={data} outlines={guide} />
              ) : (
                <EdgeMedia src={artUrl} width={640} alt={title} className="w-full" />
              )}
            </div>
          ) : (
            <ViewerProfileSidebarPreview background={data} width={320} outlines={guide} />
          );
        break;
      }
      case 'sticker':
        content =
          view === 'art' ? (
            <EdgeMedia
              src={artUrl}
              original
              alt={title}
              className="object-contain"
              style={{ width: STICKER_SIZE.jumbo, height: STICKER_SIZE.jumbo }}
            />
          ) : (
            <EdgeMedia
              src={artUrl}
              original
              alt={title}
              className="max-h-64 max-w-64 object-contain"
            />
          );
        break;
      default:
        content = (
          <EdgeMedia
            src={artUrl}
            width={680}
            alt={title}
            className="max-h-[280px] max-w-[85%] object-contain"
          />
        );
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div
        className="relative flex items-center justify-center overflow-hidden rounded-lg border border-gray-3 dark:border-dark-4"
        style={{ ...grounds[ground], minHeight: stageHeights[kind] ?? 300 }}
      >
        {content}
      </div>

      {kind === 'frame' && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Text size="xs" c="dimmed" mr={2}>
            Avatar
          </Text>
          {avatarChoices.map((choice) => (
            <Pill key={choice} on={avatar === choice} onClick={() => setAvatar(choice)}>
              {choice}
            </Pill>
          ))}
        </div>
      )}

      {kind === 'pack' && !!members?.length && (
        <div className="flex flex-wrap items-center gap-1.5">
          <UnstyledButton
            aria-pressed={pickedMember == null}
            onClick={() => onPickMember(null)}
            title="Cover"
            className={clsx(
              'flex size-[50px] items-center justify-center overflow-hidden rounded-lg border-2 text-xs',
              pickedMember == null ? 'border-blue-4' : 'border-gray-3 dark:border-dark-4'
            )}
          >
            {coverUrl ? (
              <EdgeMedia src={coverUrl} width={84} alt="" className="size-[42px] object-contain" />
            ) : (
              'Cover'
            )}
          </UnstyledButton>
          {members.map((member) => (
            <UnstyledButton
              key={member.cosmeticId}
              aria-pressed={pickedMember === member.cosmeticId}
              aria-label={member.name}
              title={member.name}
              onClick={() => onPickMember(member.cosmeticId)}
              className={clsx(
                'flex size-[50px] items-center justify-center overflow-hidden rounded-lg border-2',
                pickedMember === member.cosmeticId
                  ? 'border-blue-4'
                  : 'border-gray-3 dark:border-dark-4'
              )}
            >
              {member.url && (
                <EdgeMedia
                  src={member.url}
                  width={84}
                  alt=""
                  className="size-[42px] object-contain"
                />
              )}
            </UnstyledButton>
          ))}
        </div>
      )}

      {!!views && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Text size="xs" c="dimmed" mr={2}>
            Show
          </Text>
          {views.map(([value, label]) => (
            <Pill key={value} on={view === value} onClick={() => setView(value)}>
              {label}
            </Pill>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {(Object.keys(grounds) as Ground[]).map((value) => (
          <Pill key={value} on={ground === value} onClick={() => setGround(value)}>
            {value}
          </Pill>
        ))}
        <span className="flex-1" />
        {guideLabel && (
          <Pill on={guide} onClick={() => setGuide(!guide)}>
            {guideLabel}
          </Pill>
        )}
      </div>
    </div>
  );
}

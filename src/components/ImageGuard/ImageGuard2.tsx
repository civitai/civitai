import type { BadgeProps } from '@mantine/core';
import { OwnerMinorFlagLabel } from '~/components/Image/OwnerMinor/OwnerMinor';
import { Alert, Badge, Button, Text } from '@mantine/core';
import { IconEye, IconEyeOff } from '@tabler/icons-react';
import clsx from 'clsx';
import Router from 'next/router';
import React, { createContext, useCallback, useContext, useMemo } from 'react';
import { create } from 'zustand';
import { useBrowsingLevelContext } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { openSetBrowsingLevelModal } from '~/components/Dialog/triggers/set-browsing-level';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { constants } from '~/server/common/constants';
import type { NsfwLevel } from '~/server/common/enums';
import {
  getBrowsingLevelLabel,
  getIsSafeBrowsingLevel,
} from '~/shared/constants/browsingLevel.constants';
import { useImageStore } from '~/store/image.store';
import classes from './ImageGuard.module.css';
import { isViewer } from '~/utils/is-viewer';
import { isBlurredLevel, isImageGuardNsfw } from '~/components/ImageGuard/image-guard-level';

type ImageProps = {
  id: number;
  type?: string;
  nsfwLevel?: number;
  userId?: number;
  user?: { id: number };
  url?: string | null;
  minor?: boolean;
  poi?: boolean;
  /** A cover's song: showing it shows a cover rated no higher, until the cover is toggled itself. */
  coverOfSongId?: number;
};

type ConnectId = string | number;
export type ConnectType =
  | 'model'
  | 'modelVersion'
  | 'review'
  | 'user'
  | 'post'
  | 'collectionItem'
  | 'collection'
  | 'bounty'
  | 'bountyEntry'
  | 'article'
  | 'comicChapter'
  | 'model3d'
  | 'crucible';

export type ImageGuardConnect = { connectType: ConnectType; connectId: ConnectId };

export type ConnectProps =
  | { connectType?: never; connectId?: never }
  | { connectType: ConnectType; connectId: ConnectId };

const useShowConnectionStore = create<Record<string, boolean>>(() => ({}));
const useShowImagesStore = create<Record<number, boolean>>(() => ({}));
/** The level each shown song was rated when the viewer chose to show it. */
const useShownSongLevelStore = create<Record<number, number>>(() => ({}));
const useLimitedToggleCountStore = create<number>(() => 0);

function getConnectionKey({
  connectId,
  connectType,
}: {
  connectType?: ConnectType;
  connectId?: ConnectId;
}) {
  if (!connectId || !connectType) return null;
  return `${connectId}_${connectType}`;
}

const ImageGuardCtx = createContext<{
  safe: boolean;
  show: boolean;
  browsingLevel: NsfwLevel;
  imageId: number;
  key: string | null;
  nsfw: boolean;
  userId?: number;
  isSong: boolean;
  imageFlag?: string;
  needsReview?: string | null;
} | null>(null);

function useImageGuardContext() {
  const context = useContext(ImageGuardCtx);
  if (!context) throw new Error('missing ImageGuardProvider');
  return context;
}

type UseImageGuardProps = {
  image: ImageProps;
} & ConnectProps;

function useImageGuard({ image, connectId, connectType }: UseImageGuardProps) {
  const currentUser = useCurrentUser();
  const { blurLevels } = useBrowsingLevelContext();
  const showImage = useShowImagesStore(useCallback((state) => state[image.id], [image.id]));
  const shownSongLevel = useShownSongLevelStore((state) =>
    image.coverOfSongId ? state[image.coverOfSongId] ?? 0 : 0
  );
  const key = getConnectionKey({ connectType, connectId });
  const { nsfwLevel = 0, tosViolation, needsReview } = useImageStore(image);

  const showConnect = useShowConnectionStore(
    useCallback((state) => (key ? state[key] : undefined), [key])
  );

  const userId = image.userId ?? image.user?.id;
  const showUnprocessed = !nsfwLevel && (currentUser?.isModerator || isViewer(currentUser, userId));
  const nsfw = isImageGuardNsfw(nsfwLevel);
  const safe = !(isBlurredLevel(nsfwLevel, blurLevels) && !showUnprocessed);
  const show = safe || (showConnect ?? showImage ?? (!!nsfwLevel && nsfwLevel <= shownSongLevel));

  return useMemo(
    () => ({
      safe,
      show,
      browsingLevel: nsfwLevel,
      imageId: image.id,
      key,
      nsfw,
      userId,
      isSong: image.type === 'audio',
      imageFlag: image.minor ? 'Minor' : image.poi ? 'POI' : undefined,
      tosViolation,
      needsReview: needsReview ?? null,
    }),
    [
      safe,
      show,
      nsfwLevel,
      image.id,
      key,
      nsfw,
      userId,
      image.type,
      image.minor,
      image.poi,
      tosViolation,
      needsReview,
    ]
  );
}

export function ImageGuard2({
  image,
  children,
  explain = true,
  explainLabel,
  inView,
  ...connectProps
}: {
  image: ImageProps;
  children: (show: boolean) => React.ReactElement | null;
  explain?: boolean;
  /** The line above the rating badge on a blurred item. */
  explainLabel?: string;
  inView?: boolean;
} & ConnectProps) {
  const state = useImageGuard({ image, ...connectProps });
  const { show, browsingLevel, tosViolation } = state;

  return (
    <ImageGuardCtx.Provider value={state}>
      <ImageGuardContentInner
        show={show}
        browsingLevel={browsingLevel}
        tosViolation={tosViolation}
        explain={explain}
        explainLabel={explainLabel}
        inView={inView}
      >
        {children(show)}
      </ImageGuardContentInner>
    </ImageGuardCtx.Provider>
  );
}

function ImageGuardContentInner({
  show,
  explain,
  explainLabel = 'This image is rated',
  browsingLevel,
  tosViolation,
  children,
  inView,
}: {
  show: boolean;
  explain?: boolean;
  explainLabel?: string;
  browsingLevel: number;
  tosViolation?: boolean;
  children: React.ReactNode;
  inView?: boolean;
}) {
  return (
    <>
      {(inView === undefined || inView) && !show && explain && (
        <BlurToggle>
          {(toggle) => (
            <div
              className="pointer-events-none absolute left-1/2 top-1/2 z-20 flex flex-col items-center gap-2 text-white"
              style={{ transform: 'translate(-50%, -60%)' }}
            >
              <Text size="sm" className="shadow-black/50 text-shadow-sm">
                {explainLabel}
              </Text>
              <Badge
                color="red"
                size="xl"
                classNames={{ root: getBrowsingLevelClass(classes.root, browsingLevel) }}
                className="min-w-[32px] text-center shadow shadow-black/30"
              >
                {getBrowsingLevelLabel(browsingLevel)}
              </Badge>
              <Button className={classes.showButton} onClick={toggle} radius="xl">
                Show
              </Button>
            </div>
          )}
        </BlurToggle>
      )}
      {tosViolation ? (
        <div className="flex size-full items-center justify-center">
          <Alert color="red">TOS Violation</Alert>
        </div>
      ) : (
        children
      )}
    </>
  );
}

const imageFlagSectionStyles: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  marginRight: 'calc(var(--badge-padding-x) * -1)',
  paddingLeft: 'var(--badge-padding-x-xs)',
  paddingRight: 'var(--badge-padding-x)',
  borderTopRightRadius: 'var(--badge-radius)',
  borderBottomRightRadius: 'var(--badge-radius)',
  backgroundColor: 'var(--mantine-color-yellow-filled)',
  color: 'var(--mantine-color-black)',
  height: '100%',
};

function ImageFlagSection({ label }: { label: string }) {
  return <span style={imageFlagSectionStyles}>{label}</span>;
}

const imageFlagRightSectionStyles: React.CSSProperties = {
  height: '100%',
  maxHeight: 'none',
  marginInlineStart: 'var(--badge-padding-x)',
};

function BlurToggle({
  className,
  classNames,
  children,
  sfwClassName,
  nsfwClassName,
  color,
  alwaysVisible,
  ...badgeProps
}: Omit<BadgeProps, 'children'> & {
  children?: (toggle: (e: React.MouseEvent<HTMLElement, MouseEvent>) => void) => React.ReactElement;
  sfwClassName?: string;
  nsfwClassName?: string;
  alwaysVisible?: boolean;
  title?: string;
}) {
  const currentUser = useCurrentUser();
  const { safe, show, browsingLevel, imageId, key, nsfw, userId, isSong, imageFlag, needsReview } =
    useImageGuardContext();

  const toggle = (event: React.MouseEvent<HTMLElement, MouseEvent>) =>
    toggleShow({
      event,
      isAuthed: !!currentUser,
      key,
      imageId,
      show,
      songLevel: isSong ? browsingLevel : undefined,
    });

  const handleBrowsingLevelClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    openSetBrowsingLevelModal({
      imageId,
      nsfwLevel: browsingLevel,
      isOwner: !!currentUser && currentUser.id === userId,
      subject: isSong ? 'song' : 'image',
    });
  };

  if (children) {
    return children(toggle);
  }

  if (!browsingLevel) return null;

  const badgeClass = clsx(className, {
    [sfwClassName ? sfwClassName : '']: !nsfw,
    [nsfwClassName ? nsfwClassName : '']: nsfw,
  });

  const isOwner = isViewer(currentUser, userId);
  const ownerCanSeeFlag = isOwner && !needsReview;
  const showImageFlag = (currentUser?.isModerator || ownerCanSeeFlag) && imageFlag;
  const imageFlagRight = !showImageFlag ? undefined : isOwner && imageFlag === 'Minor' ? (
    <OwnerMinorFlagLabel imageId={imageId}>
      <ImageFlagSection label={imageFlag} />
    </OwnerMinorFlagLabel>
  ) : (
    <ImageFlagSection label={imageFlag} />
  );
  const imageFlagStyles = showImageFlag ? { section: imageFlagRightSectionStyles } : undefined;

  const isOwnerOrModerator = currentUser?.isModerator || (userId && currentUser?.id === userId);

  // Safe content (SFW or NSFW already-revealed-from-blur): no toggle is
  // needed. Render the level badge for any viewer when `alwaysVisible` is
  // set, otherwise keep the legacy mod-/owner-/imageFlag-only behavior.
  if (safe) {
    if (isOwnerOrModerator || alwaysVisible) {
      return (
        <Badge
          classNames={{ root: getBrowsingLevelClass(classes.root, browsingLevel) }}
          className={badgeClass}
          onClick={isOwnerOrModerator ? handleBrowsingLevelClick : undefined}
          color={!nsfw ? color : undefined}
          rightSection={imageFlagRight}
          styles={imageFlagStyles}
          {...badgeProps}
        >
          {getBrowsingLevelLabel(browsingLevel)}
        </Badge>
      );
    }
    if (showImageFlag) {
      return (
        <Badge
          classNames={{ root: getBrowsingLevelClass(classes.root, browsingLevel) }}
          className={badgeClass}
          color={!nsfw ? color : undefined}
          rightSection={imageFlagRight}
          styles={imageFlagStyles}
          {...badgeProps}
        >
          {getBrowsingLevelLabel(browsingLevel)}
        </Badge>
      );
    }
    return null;
  }

  // Non-safe (NSFW + currently blurred OR revealed-but-still-NSFW under
  // user's blur preference): the badge is the toggle. When
  // `alwaysVisible` is set, prepend the level label inside the same
  // pill so the viewer still sees the rating without sacrificing the
  // show/hide affordance.
  return (
    <Badge
      component="button"
      // Name the icon-only toggle (button-name a11y). When `alwaysVisible` the
      // browsing-level label text is the accessible name, so don't override it.
      aria-label={alwaysVisible ? undefined : show ? 'Hide content' : 'Show content'}
      classNames={{ ...classNames, root: getBrowsingLevelClass(classes.root, browsingLevel) }}
      className={clsx(badgeClass, 'pointer-events-auto cursor-pointer')}
      rightSection={imageFlagRight}
      styles={imageFlagStyles}
      {...badgeProps}
      onClick={toggle}
    >
      <span className="inline-flex items-center gap-1">
        {alwaysVisible && (
          <span className="font-bold leading-none">{getBrowsingLevelLabel(browsingLevel)}</span>
        )}
        {show ? (
          <IconEyeOff size={14} strokeWidth={2.5} />
        ) : (
          <IconEye size={14} strokeWidth={2.5} />
        )}
      </span>
    </Badge>
  );
}

function toggleShow({
  event,
  isAuthed,
  key,
  imageId,
  show,
  songLevel,
}: {
  event: React.MouseEvent<HTMLElement, MouseEvent>;
  isAuthed: boolean;
  key: string | null;
  imageId: number;
  show: boolean;
  /** Set for a song. */
  songLevel?: number;
}) {
  event.preventDefault();
  event.stopPropagation();
  const limitedToggleCount = useLimitedToggleCountStore.getState();
  const hasHitLimit = limitedToggleCount >= constants.imageGuard.noAccountLimit;

  // handle limited toggles for unauthenticated users
  if (!isAuthed && hasHitLimit) {
    openConfirm({
      message: (
        <Text size="sm" fw={500} style={{ flex: 1 }}>
          Login now to continue viewing mature content and unblur everything.
        </Text>
      ),
      onConfirm: () => Router.push(`/login?returnUrl=${Router.asPath}&reason=blur-toggle`),
      labels: { cancel: 'Cancel', confirm: 'Continue' },
      id: 'limited-toggle-modal',
    });
  }

  if (!hasHitLimit) {
    if (key) useShowConnectionStore.setState(() => ({ [key]: !show }));
    else useShowImagesStore.setState(() => ({ [imageId]: !show }));
    if (songLevel) useShownSongLevelStore.setState(() => ({ [imageId]: show ? 0 : songLevel }));
  }

  // increment unauthed user toggle count
  if (!isAuthed) {
    useLimitedToggleCountStore.setState((state) => state + 1);
  }
}

ImageGuard2.BlurToggle = BlurToggle;

export function ImageGuardContent({
  image,
  children,
  explain = true,
  explainLabel,
  ...connectProps
}: {
  image: ImageProps;
  explain?: boolean;
  /** The line above the rating badge on a blurred item. */
  explainLabel?: string;
  children: (show: boolean) => React.ReactElement | null;
} & ConnectProps) {
  const state = useImageGuard({ image, ...connectProps });
  const { show, browsingLevel, tosViolation } = state;

  return (
    <ImageGuardContentInner
      show={show}
      browsingLevel={browsingLevel}
      tosViolation={tosViolation}
      explain={explain}
      explainLabel={explainLabel}
    >
      {children(show)}
    </ImageGuardContentInner>
  );
}

function getBrowsingLevelClass(className?: string, browsingLevel?: number) {
  return clsx(className, { [classes.red]: !getIsSafeBrowsingLevel(browsingLevel ?? 0) });
}

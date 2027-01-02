import { useComputedColorScheme } from '@mantine/core';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { openLoginHere } from '~/components/Login/requireLogin';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type {
  FeaturePageCommentEditInput,
  FeaturePageCommentInput,
  FeaturePageCommentReportInput,
  FeaturePageLiveCommentsInput,
  FeaturePageCommentRetractInput,
  FeaturePageVoteInput,
  FeaturePageMineInput,
} from '~/server/schema/feature-pages.schema';
import type { FeaturePageViewerCard } from '~/server/services/feature-pages/viewer-card';
import { useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { FEATURE_PAGES_SET_USERNAME_MESSAGE } from '~/shared/constants/feature-pages.constants';
import { getSettingHref } from '~/components/Account/setting-links';
import type { FeaturePageHostDeps } from './featurePageHostLogic';
import { createFeaturePageHost, FEATURE_PAGE_SANDBOX } from './featurePageHostLogic';

type FrameDeps = Omit<FeaturePageHostDeps, 'embedOrigin' | 'frameWindow'>;

export function FeaturePageHost({
  src,
  origin,
  feature,
  title,
  viewerAuthor,
  viewerCard,
}: {
  src: string;
  origin: string;
  feature: string;
  title: string;
  viewerAuthor: string | null;
  viewerCard: FeaturePageViewerCard | null;
}) {
  const router = useRouter();
  const currentUser = useCurrentUser();
  const theme = useComputedColorScheme('dark');
  const utils = trpc.useUtils();
  const { mutateAsync: vote } = trpc.featurePages.vote.useMutation();
  const { mutateAsync: comment } = trpc.featurePages.comment.useMutation();
  const { mutateAsync: editComment } = trpc.featurePages.edit.useMutation();
  const { mutateAsync: retractComment } = trpc.featurePages.retract.useMutation();
  const { mutateAsync: reportComment } = trpc.featurePages.report.useMutation();
  // The site masks profanity for viewers who blur mature content (RenderHtml does the same).
  const maskProfanity = useBrowsingSettings((state) => state.blurNsfw);
  const signedIn = !!currentUser;
  const discussion = useFeatureFlags().featurePagesDiscussion;

  const deps = useMemo<FrameDeps>(
    () => ({
      feature,
      theme,
      signedIn,
      maskProfanity,
      discussion,
      viewerAuthor,
      viewerCard,
      openLogin: () => openLoginHere('perform-action'),
      vote: (input) => vote(input as FeaturePageVoteInput),
      comment: (input) => comment(input as FeaturePageCommentInput),
      onNeedsUsername: () =>
        showErrorNotification({
          title: 'Username needed',
          error: { message: FEATURE_PAGES_SET_USERNAME_MESSAGE },
          reason: (
            <>
              {FEATURE_PAGES_SET_USERNAME_MESSAGE}{' '}
              <Link href={getSettingHref('account-info')} className="underline">
                Set your username
              </Link>
            </>
          ),
        }),
      editComment: (input) => editComment(input as FeaturePageCommentEditInput),
      retractComment: (input) => retractComment(input as FeaturePageCommentRetractInput),
      reportComment: (input) => reportComment(input as FeaturePageCommentReportInput),
      mine: (input) =>
        utils.featurePages.mine.fetch(input as FeaturePageMineInput, { staleTime: 0 }),
      comments: (input) =>
        utils.featurePages.comments.list.fetch(input as FeaturePageLiveCommentsInput, {
          staleTime: 0,
        }),
      navigate: (req) => {
        if (req.target === 'new_tab') window.open(req.href, '_blank', 'noopener');
        else void router.push(req.href);
      },
    }),
    [
      feature,
      theme,
      signedIn,
      maskProfanity,
      discussion,
      viewerAuthor,
      viewerCard,
      router,
      utils,
      vote,
      comment,
      editComment,
      retractComment,
      reportComment,
    ]
  );

  return <FeaturePageFrame src={src} origin={origin} title={title} deps={deps} />;
}

export function FeaturePageFrame({
  src,
  origin,
  title = 'Feature',
  deps,
}: {
  src: string;
  origin: string;
  title?: string;
  deps: FrameDeps;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  // Null until the frame posts fp-height; an older frame keeps the viewport-height sizing.
  const [height, setHeight] = useState<number | null>(null);
  const sendInitRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    const host = createFeaturePageHost({
      ...deps,
      embedOrigin: origin,
      frameWindow: () => iframeRef.current?.contentWindow,
      onHeight: setHeight,
    });
    window.addEventListener('message', host.onMessage);
    sendInitRef.current = host.sendInit;
    host.sendInit();
    return () => window.removeEventListener('message', host.onMessage);
  }, [origin, deps]);

  return (
    <iframe
      ref={iframeRef}
      onLoad={() => sendInitRef.current?.()}
      src={src}
      title={title}
      sandbox={FEATURE_PAGE_SANDBOX}
      // The launch video's fullscreen button; a cross-origin frame may not go fullscreen without it.
      allow="fullscreen"
      referrerPolicy="no-referrer"
      // -mt-3 cancels the sub nav's mb-3 so the banner meets it.
      className="-mt-3 block w-full border-0"
      style={
        height !== null
          ? { height }
          : { height: 'calc(100dvh - var(--header-height, 60px))', minHeight: 640 }
      }
    />
  );
}

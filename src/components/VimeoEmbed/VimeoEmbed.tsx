import type { BoxProps } from '@mantine/core';
import { Box, Loader } from '@mantine/core';
import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';
import { ConsentBlockedEmbed } from '~/components/Consent/ConsentBlockedEmbed';
import { useThirdPartyConsent } from '~/components/Consent/consent.context';
import { trpc } from '~/utils/trpc';
import styles from './VimeoEmbed.module.scss';
import { isVimeoOrigin, readVimeoPlayerMessage } from './vimeo-player-message';

/**
 * How long the player has to report it is ready before the fallback is shown. A video Vimeo will
 * not play (disabled, removed, domain-restricted) loads Vimeo's error page, which never reports.
 */
export const VIMEO_READY_TIMEOUT_MS = 10_000;

export const VimeoEmbed = ({
  videoId,
  autoplay,
  fallbackContent,
  className,
  ...props
}: { videoId: string; autoplay?: boolean; fallbackContent?: React.ReactNode } & BoxProps) => {
  const { allowed } = useThirdPartyConsent();
  const { data, isLoading } = trpc.vimeo.checkVideoAvailable.useQuery(
    { id: videoId },
    { enabled: allowed }
  );
  const [useFallbackContent, setUseFallbackContent] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const readyRef = useRef(false);
  const hasFallback = !!fallbackContent;

  useEffect(() => {
    // Don't latch fallback while the availability query is disabled (consent
    // rejected). Otherwise rejecting then later accepting consent leaves the
    // component stuck on fallback even after the iframe URL resolves.
    if (!allowed) {
      setUseFallbackContent(false);
      return;
    }
    if (!data && !isLoading) {
      setUseFallbackContent(true);
    }
  }, [allowed, data, isLoading]);

  // The API can report a video playable that the player then refuses: fall back unless the
  // player itself says it is ready.
  useEffect(() => {
    if (!allowed || !data || !hasFallback) return;
    readyRef.current = false;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow || !isVimeoOrigin(event.origin)) return;
      const kind = readVimeoPlayerMessage(event.data);
      if (kind === 'ready') readyRef.current = true;
      else if (kind === 'error' && !readyRef.current) setUseFallbackContent(true);
    };
    window.addEventListener('message', onMessage);
    const timer = window.setTimeout(() => {
      if (!readyRef.current) setUseFallbackContent(true);
    }, VIMEO_READY_TIMEOUT_MS);
    return () => {
      window.removeEventListener('message', onMessage);
      window.clearTimeout(timer);
    };
  }, [allowed, data, hasFallback]);

  if (!allowed) {
    return (
      <Box {...props} className={clsx(styles.vimeoWrapper, className)}>
        <ConsentBlockedEmbed kind="vimeo" />
      </Box>
    );
  }

  if (useFallbackContent && fallbackContent) {
    return <>{fallbackContent}</>;
  }

  if (isLoading) {
    return (
      <Box {...props}>
        <Loader m="auto" />
      </Box>
    );
  }

  return (
    <Box
      {...props}
      id={videoId}
      data-vimeo-id={videoId}
      className={clsx(styles.vimeoWrapper, className)}
    >
      {data && (
        <iframe
          ref={iframeRef}
          src={`${data}&autoplay=1&transparent=0`}
          // A player that loaded before the listener was attached answers a ping with `ready`.
          onLoad={(e) => e.currentTarget.contentWindow?.postMessage({ method: 'ping' }, '*')}
          allowFullScreen
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
        />
      )}
    </Box>
  );
};

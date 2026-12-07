import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { enqueueTrackEvent } from '~/components/TrackView/trackEventBuffer';
import type { ImageSidebarAction, ImageSidebarCard } from '~/server/schema/track.schema';

type SendImageSidebarEvent = (
  card: ImageSidebarCard,
  action: ImageSidebarAction,
  extra?: { tab?: string; targetId?: number }
) => void;

const noop: SendImageSidebarEvent = () => undefined;

const ImageSidebarEventsContext = createContext<SendImageSidebarEvent>(noop);

/** Records interactions with the image detail sidebar's cards. Components it wraps report through
 * `useImageSidebarEvent`; the same components rendered anywhere else report nothing. */
export function ImageSidebarEventsProvider({
  imageId,
  children,
}: {
  imageId: number;
  children: ReactNode;
}) {
  const send = useMemo<SendImageSidebarEvent>(
    () => (card, action, extra) =>
      enqueueTrackEvent({ kind: 'imageSidebar', data: { imageId, card, action, ...extra } }),
    [imageId]
  );
  return (
    <ImageSidebarEventsContext.Provider value={send}>{children}</ImageSidebarEventsContext.Provider>
  );
}

export function useImageSidebarEvent() {
  return useContext(ImageSidebarEventsContext);
}

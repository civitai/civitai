import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import {
  collapsibleCardStorageKey,
  GENERATION_DATA_CARD_KEY,
  SHOW_ALL_TAGS_KEY,
} from '~/components/Image/DetailV2/image-sidebar-storage';
import { enqueueTrackEvent } from '~/components/TrackView/trackEventBuffer';
import type { ImageSidebarAction, ImageSidebarCard } from '~/server/schema/track.schema';

type SendImageSidebarEvent = (
  card: ImageSidebarCard,
  action: ImageSidebarAction,
  extra?: { tab?: string; targetId?: number }
) => void;

const noop: SendImageSidebarEvent = () => undefined;

const ImageSidebarEventsContext = createContext<SendImageSidebarEvent>(noop);

const STATE_SENT_KEY = 'image-sidebar-state-sent';

/** True once per browser session. Without session storage it never is: a state row per image view
 * is what the once-per-session rule exists to avoid. */
function takeFirstViewOfSession() {
  try {
    if (sessionStorage.getItem(STATE_SENT_KEY)) return false;
    sessionStorage.setItem(STATE_SENT_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

function readStoredBoolean(key: string, fallback: boolean) {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    return typeof value === 'boolean' ? value : fallback;
  } catch {
    return fallback;
  }
}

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

  // The folds a reader starts from. Generation data opens by default and both folds are remembered,
  // so open/close rows alone cannot say how many readers have a card folded.
  useEffect(() => {
    if (!takeFirstViewOfSession()) return;
    const state = (open: boolean) => (open ? 'initialOpen' : 'initialClosed');
    send(
      'generationData',
      state(readStoredBoolean(collapsibleCardStorageKey(GENERATION_DATA_CARD_KEY), true))
    );
    send('tags', state(readStoredBoolean(SHOW_ALL_TAGS_KEY, false)));
    // Once per session, on the first image's mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <ImageSidebarEventsContext.Provider value={send}>{children}</ImageSidebarEventsContext.Provider>
  );
}

export function useImageSidebarEvent() {
  return useContext(ImageSidebarEventsContext);
}

import { readLocalStorageValue } from '@mantine/hooks';
import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import {
  collapsibleCardStorageKey,
  GENERATION_DATA_CARD_KEY,
  HOW_MADE_CARD_KEY,
  howMadeDefaultOpen,
  SHOW_ALL_TAGS_KEY,
  TAGS_CARD_KEY,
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

/** Records interactions with the image detail sidebar's cards. Components it wraps report through
 * `useImageSidebarEvent`; the same components rendered anywhere else report nothing. */
export function ImageSidebarEventsProvider({
  imageId,
  howMade = false,
  children,
}: {
  imageId: number;
  /** The new sidebar: "How it was made" replaces Generation data, and the tags are a card, so
   * their folds are the ones reported. */
  howMade?: boolean;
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
    if (howMade)
      send(
        'howMade',
        state(
          readLocalStorageValue({
            key: collapsibleCardStorageKey(HOW_MADE_CARD_KEY),
            defaultValue: howMadeDefaultOpen(),
          })
        )
      );
    else
      send(
        'generationData',
        state(
          readLocalStorageValue({
            key: collapsibleCardStorageKey(GENERATION_DATA_CARD_KEY),
            defaultValue: true,
          })
        )
      );
    send(
      'tags',
      state(
        readLocalStorageValue({
          key: howMade ? collapsibleCardStorageKey(TAGS_CARD_KEY) : SHOW_ALL_TAGS_KEY,
          defaultValue: false,
        })
      )
    );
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

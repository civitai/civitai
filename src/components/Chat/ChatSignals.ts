import produce from 'immer';
import { useCallback, useEffect, useRef } from 'react';
import useSound from 'use-sound';
import { useSignalConnection } from '~/components/Signals/SignalsProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { SignalMessages } from '~/server/common/enums';
import type { ChatReactionSignal } from '~/server/services/chat-reaction.service';
import { ChatMessageType, ChatNotifyLevel } from '~/shared/utils/prisma/enums';
import {
  reviveChatMessageDates,
  shouldNotifyForMessage,
  upsertChatInList,
} from '~/shared/utils/chat';
import type { ChatAllMessages, ChatCreateChat, ChatListMessage } from '~/types/router';
import { isApril1 } from '~/utils/date-helpers';
import { trpc } from '~/utils/trpc';

const messageSound = isApril1() ? '/sounds/messageu.mp3' : '/sounds/message2.mp3';
const volume = isApril1() ? 0.2 : 0.5;

export const useChatNewMessageSignal = () => {
  const queryUtils = trpc.useUtils();
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const [play] = useSound(messageSound, { volume });

  // Signals that arrive while the list is loading share one fetch.
  const listFetch = useRef<Promise<ChatListMessage[]> | null>(null);
  const live = useRef({ mounted: true, userId: currentUser?.id });
  useEffect(() => {
    live.current = { mounted: true, userId: currentUser?.id };
    return () => {
      live.current = { mounted: false, userId: undefined };
    };
  }, [currentUser?.id]);

  const onUpdate = useCallback(
    async (updated: ChatAllMessages[number]) => {
      // - if chat is off or it's your message, ignore
      if (!currentUser || !features.chat || updated.userId === currentUser.id) return;

      // The member's notify level lives only on the list. Before the chat panel
      // has loaded it, fetch it: guessing would ring a conversation set to Nothing.
      let chats = queryUtils.chat.getAllByUser.getData();
      if (!chats) {
        const userId = currentUser.id;
        listFetch.current ??= queryUtils.chat.getAllByUser.ensureData().finally(() => {
          listFetch.current = null;
        });
        const stillHere = () => live.current.mounted && live.current.userId === userId;
        try {
          chats = await listFetch.current;
        } catch {
          // stay silent and let the server's count, which honours Nothing, decide the badge
          if (stillHere()) queryUtils.chat.getUnreadCount.invalidate();
          return;
        }
        if (!stillHere()) return;
      }

      const thisChat = chats.find((c) => c.id === updated.chatId);
      // A chat absent from the list is one this user deleted — the message that
      // just arrived is the first past their watermark, so refetch to bring it
      // back rather than dropping the signal.
      if (!thisChat) {
        // The server may have re-armed this member into Requests, in which case
        // its unread count is 0 — refetch rather than incrementing below.
        queryUtils.chat.getAllByUser.invalidate();
        queryUtils.chat.getUnreadCount.invalidate();
        return;
      }

      const myMember = thisChat.chatMembers.find((cm) => cm.userId === currentUser.id);
      const notify =
        !!myMember &&
        shouldNotifyForMessage({
          level: myMember.notifyLevel,
          content: updated.content,
          username: currentUser.username,
        });

      // - add the message to the chat list at the end
      queryUtils.chat.getInfiniteMessages.setInfiniteData(
        { chatId: updated.chatId },
        produce((old) => {
          if (!old) return old;

          // The backend returns messages grouped in chunks (pages).
          // `old.pages[0]` contains the newest chunk of messages, while older messages
          // are appended to the end of the array during infinite scrolling.
          // Therefore, new incoming messages must be appended to `pages[0]`.
          const newestPage = old.pages[0];
          newestPage.items.push(reviveChatMessageDates(updated));
        })
      );

      // - skip the rest for embeds
      if (updated.contentType === ChatMessageType.Embed) return;

      // - update the most recent message for preview (tk: skip image/video/audio when those are used)
      queryUtils.chat.getAllByUser.setData(
        undefined,
        produce((old) => {
          if (!old) return old;

          const thisChat = old.find((o) => o.id === updated.chatId);
          if (!thisChat) return old;
          thisChat.messages = [
            {
              content: updated.content,
              userId: updated.userId,
              contentType: updated.contentType,
              createdAt: new Date(updated.createdAt),
            },
          ];
        })
      );

      // - a conversation set to Nothing (or Mentions, unmentioned) still updates
      //   in place; it just does not announce itself
      if (!notify) return;

      // - a message in a Request counts, silently, and only the server knows
      //   whether its author is blocked or banned, so refetch rather than +1
      if (myMember?.filteredAt) {
        queryUtils.chat.getUnreadCount.invalidate();
        return;
      }

      // - increment the unread message count
      queryUtils.chat.getUnreadCount.setData(
        undefined,
        produce((old) => {
          if (!old) return old;

          const tChat = old.find((c) => c.chatId === updated.chatId);
          if (!tChat) {
            old.push({ chatId: updated.chatId, cnt: 1 });
          } else {
            tChat.cnt++;
          }
        })
      );

      // - play a sound
      const userSettings = queryUtils.chat.getUserSettings.getData();
      // this will play if no key is present (default not muted)
      if (userSettings?.muteSounds !== true) {
        // TODO maybe only play if window is open?
        play();
      }
    },
    [queryUtils, play, currentUser, features.chat]
  );

  useSignalConnection(SignalMessages.ChatNewMessage, onUpdate);
};

/**
 * A deleted message is hidden for everyone, so the other participant has to drop
 * it too — otherwise they keep rendering something that no longer exists.
 */
export const useChatMessageDeletedSignal = () => {
  const queryUtils = trpc.useUtils();

  const onUpdate = useCallback(
    ({ messageId, chatId }: { messageId: number; chatId: number }) => {
      queryUtils.chat.getInfiniteMessages.setInfiniteData(
        { chatId },
        produce((old) => {
          if (!old) return old;
          for (const page of old.pages) {
            const idx = page.items.findIndex((m) => m.id === messageId);
            if (idx !== -1) page.items.splice(idx, 1);
          }
        })
      );
      // The list preview may have been quoting the message that just went away.
      queryUtils.chat.getAllByUser.invalidate();
    },
    [queryUtils]
  );

  useSignalConnection(SignalMessages.ChatMessageDeleted, onUpdate);
};

/**
 * A moderator edit rewrites content in place, so both participants keep
 * rendering the original until this patches their cache.
 */
export const useChatMessageUpdatedSignal = () => {
  const queryUtils = trpc.useUtils();

  const onUpdate = useCallback(
    ({
      messageId,
      chatId,
      content,
      maskedContent,
      editedAt,
    }: {
      messageId: number;
      chatId: number;
      content: string;
      maskedContent?: string | null;
      editedAt: string;
    }) => {
      queryUtils.chat.getInfiniteMessages.setInfiniteData(
        { chatId },
        produce((old) => {
          if (!old) return old;
          for (const page of old.pages) {
            const msg = page.items.find((m) => m.id === messageId);
            if (msg) {
              msg.content = content;
              // The new text's masked copy, never the old one; absent leaves masking to the browser.
              msg.maskedContent = maskedContent;
              msg.editedAt = new Date(editedAt);
            }
          }
        })
      );
      queryUtils.chat.getAllByUser.invalidate();
    },
    [queryUtils]
  );

  useSignalConnection(SignalMessages.ChatMessageUpdated, onUpdate);
};

/** Adds or removes one reaction in the cached messages. Applying the same change twice does nothing. */
export function patchChatReaction(
  queryUtils: ReturnType<typeof trpc.useUtils>,
  { chatId, messageId, userId, reaction, active }: ChatReactionSignal
) {
  queryUtils.chat.getInfiniteMessages.setInfiniteData(
    { chatId },
    produce((old) => {
      const message = old?.pages.flatMap((page) => page.items).find((m) => m.id === messageId);
      if (!message) return;
      const others = (message.reactions ?? []).filter(
        (r) => r.userId !== userId || r.reaction !== reaction
      );
      if (!active) message.reactions = others;
      else if (others.length === (message.reactions?.length ?? 0))
        message.reactions = [...others, { userId, reaction }];
    })
  );
}

export const useChatMessageReactionSignal = () => {
  const queryUtils = trpc.useUtils();
  const features = useFeatureFlags();

  const onUpdate = useCallback(
    (signal: ChatReactionSignal) => {
      // The signal reaches everyone in the chat; only a viewer with the feature is shown reactions.
      if (features.chatReactions) patchChatReaction(queryUtils, signal);
    },
    [queryUtils, features.chatReactions]
  );

  useSignalConnection(SignalMessages.ChatMessageReaction, onUpdate);
};

/**
 * A rename lands on everyone else's list, which otherwise keeps showing the old
 * title until something else refetches it.
 */
export const useChatRoomUpdatedSignal = () => {
  const queryUtils = trpc.useUtils();

  const onUpdate = useCallback(
    ({ id, name }: { id: number; name: string | null }) => {
      queryUtils.chat.getAllByUser.setData(
        undefined,
        produce((old) => {
          const thisChat = old?.find((c) => c.id === id);
          if (!thisChat) return old;
          thisChat.name = name;
        })
      );
    },
    [queryUtils]
  );

  useSignalConnection(SignalMessages.ChatRoomUpdated, onUpdate);
};

/**
 * Somebody joined, was invited, left, was removed, or handed the group over.
 *
 * The payload is the chat id alone, so this refetches rather than patching:
 * member rows are scoped per-recipient on the way out of `getAllByUser`, and a
 * signal broadcast to the whole conversation has no per-recipient shape to
 * carry them in. Without it the member list, the admin crown and the "you were
 * removed" state only moved on a full page load.
 */
export const useChatMembersUpdatedSignal = () => {
  const queryUtils = trpc.useUtils();

  const onUpdate = useCallback(() => {
    queryUtils.chat.getAllByUser.invalidate();
  }, [queryUtils]);

  useSignalConnection(SignalMessages.ChatMembersUpdated, onUpdate);
};

export const useChatNewRoomSignal = () => {
  const queryUtils = trpc.useUtils();
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const [play] = useSound(messageSound, { volume });

  const onUpdate = useCallback(
    (updated: ChatCreateChat) => {
      if (!currentUser || !features.chat || updated.ownerId === currentUser.id) return;

      // A request counts in the header badge but stays silent. Refetch rather than
      // +1: the server leaves out a request from a blocked or banned sender.
      const myMember = updated.chatMembers?.find((cm) => cm.userId === currentUser.id);
      if (myMember?.filteredAt) {
        queryUtils.chat.getAllByUser.invalidate();
        queryUtils.chat.getUnreadCount.invalidate();
        return;
      }

      const revived = { ...updated, createdAt: new Date(updated.createdAt) };
      queryUtils.chat.getAllByUser.setData(undefined, (old) => upsertChatInList(old, revived));

      // Added to a group already set to Nothing or Mentions: there is no message
      // to mention anyone yet, so stay silent and let the server count it.
      if (myMember && myMember.notifyLevel !== ChatNotifyLevel.All) {
        queryUtils.chat.getUnreadCount.invalidate();
        return;
      }

      queryUtils.chat.getUnreadCount.setData(
        undefined,
        produce((old) => {
          if (!old) return old;
          if (old.some((c) => c.chatId === updated.id)) return old;
          old.push({ chatId: updated.id, cnt: 1 });
        })
      );

      const userSettings = queryUtils.chat.getUserSettings.getData();
      if (userSettings?.muteSounds !== true) {
        play();
      }
    },
    [queryUtils, play, currentUser, features.chat]
  );

  useSignalConnection(SignalMessages.ChatNewRoom, onUpdate);
};

import { UnstyledButton } from '@mantine/core';
import { IconMoodPlus } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { patchChatReaction } from '~/components/Chat/ChatSignals';
import classes from '~/components/Chat/ExistingChat.module.scss';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { Tooltip } from '~/components/MantineOverlays';
import { Sticker } from '~/components/Sticker/Sticker';
import { StickerPicker } from '~/components/Sticker/StickerPicker';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useLongPress } from '~/hooks/useLongPress';
import type { ChatReaction } from '~/server/services/chat-reaction.service';
import { formatStickerReactionKey, parseReactionKey } from '~/shared/utils/reaction-key';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

type ReactableMessage = { id: number; chatId: number; reactions?: ChatReaction[] };
type Member = { userId: number; user: { username: string | null } };

/** How long the names stay up after a hold, which has no pointer-leave to close them. */
const HELD_NAMES_MS = 3000;

const stickerIdOf = (reaction: string) => {
  const parsed = parseReactionKey(reaction);
  return parsed?.kind === 'sticker' ? parsed.cosmeticId : undefined;
};

export const reactionStickerIds = (reactions: ChatReaction[] = []) =>
  reactions.flatMap((r) => stickerIdOf(r.reaction) ?? []);

function useSetReaction(message: ReactableMessage) {
  const currentUser = useCurrentUser();
  const queryUtils = trpc.useUtils();
  const patch = (reaction: string, active: boolean) => {
    if (currentUser)
      patchChatReaction(queryUtils, {
        chatId: message.chatId,
        messageId: message.id,
        userId: currentUser.id,
        reaction,
        active,
      });
  };
  const { mutate } = trpc.chat.setReaction.useMutation({
    onMutate: ({ reaction, active }) => patch(reaction, active),
    onError: (error, { reaction, active }) => {
      patch(reaction, !active);
      showErrorNotification({
        title: active ? 'Could not add your reaction' : 'Could not take back your reaction',
        error: new Error(error.message),
      });
    },
  });
  const mine = new Set(
    message.reactions?.filter((r) => r.userId === currentUser?.id).map((r) => r.reaction)
  );

  return {
    mine,
    toggle: (reaction: string) =>
      mutate({ messageId: message.id, reaction, active: !mine.has(reaction) }),
    // Picking one you already have must not undo it.
    add: (reaction: string) => {
      if (!mine.has(reaction)) mutate({ messageId: message.id, reaction, active: true });
    },
  };
}

export function MessageReactions({
  message,
  members,
  blockedIds,
}: {
  message: ReactableMessage;
  members?: Member[];
  blockedIds: Set<number>;
}) {
  const currentUser = useCurrentUser();
  const { mine, toggle } = useSetReaction(message);

  const userIdsByReaction = new Map<string, number[]>();
  for (const { userId, reaction } of message.reactions ?? []) {
    if (blockedIds.has(userId)) continue;
    userIdsByReaction.set(reaction, [...(userIdsByReaction.get(reaction) ?? []), userId]);
  }
  if (!userIdsByReaction.size) return null;

  const nameOf = (userId: number) =>
    userId === currentUser?.id
      ? 'You'
      : members?.find((m) => m.userId === userId)?.user.username ?? 'Unknown user';

  return (
    <div className={classes.reactions}>
      {[...userIdsByReaction].map(([reaction, userIds]) => (
        <ReactionChip
          key={reaction}
          reaction={reaction}
          names={userIds.map(nameOf)}
          mine={mine.has(reaction)}
          onToggle={() => toggle(reaction)}
        />
      ))}
    </div>
  );
}

function ReactionChip({
  reaction,
  names,
  mine,
  onToggle,
}: {
  reaction: string;
  names: string[];
  mine: boolean;
  onToggle: () => void;
}) {
  const [held, setHeld] = useState(false);
  const { handlers } = useLongPress(() => setHeld(true));
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => setHeld(false), HELD_NAMES_MS);
    return () => clearTimeout(timer);
  }, [held]);

  const stickerId = stickerIdOf(reaction);

  return (
    <Tooltip label={names.join(', ')} opened={held || undefined} multiline maw={260} withArrow>
      <UnstyledButton
        className={classes.reaction}
        aria-pressed={mine}
        aria-label={`${stickerId ? 'Sticker' : reaction} from ${names.join(', ')}`}
        onClick={onToggle}
        {...handlers}
      >
        {stickerId ? (
          <Sticker cosmeticId={stickerId} size={20} />
        ) : (
          <span className={classes.reactionEmoji}>{reaction}</span>
        )}
        {names.length}
      </UnstyledButton>
    </Tooltip>
  );
}

export function ReactButton({
  message,
  onOpenedChange,
}: {
  message: ReactableMessage;
  onOpenedChange: (opened: boolean) => void;
}) {
  const { add } = useSetReaction(message);

  return (
    <StickerPicker
      surface="chat"
      allEmoji
      onOpenedChange={onOpenedChange}
      onSelectEmoji={add}
      onSelect={(sticker) => add(formatStickerReactionKey(sticker.id))}
      target={
        <LegacyActionIcon size="sm" variant="subtle" aria-label="React">
          <IconMoodPlus size={16} />
        </LegacyActionIcon>
      }
    />
  );
}

import { Prisma } from '@prisma/client';
import { env } from '~/env/server';
import { SignalMessages } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import type { SetChatReactionInput } from '~/server/schema/chat.schema';
import { isAccountMuted } from '~/server/services/account-standing.service';
import { throwIfBlockedEitherWay } from '~/server/services/block-check.service';
import { getOwnedStickerCosmetics } from '~/server/services/cosmetic.service';
import { getWithheldCosmeticIds } from '~/server/services/creator-shop-withheld';
import { signalsFetch } from '~/server/signals/signals-fetch';
import { withSignals } from '~/server/signals/wrapper';
import { inReadWindow, memberReadWindow } from '~/server/utils/chat';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { ChatMemberStatus } from '~/shared/utils/prisma/enums';
import { formatStickerReactionKey, parseReactionKey } from '~/shared/utils/reaction-key';

/** How many reactions one person can have on one message at a time. */
export const MAX_CHAT_REACTIONS_PER_MESSAGE = 5;

export type ChatReaction = { userId: number; reaction: string };
export type ChatReactionSignal = ChatReaction & {
  chatId: number;
  messageId: number;
  active: boolean;
};

// Server only: older browsers we support throw on the `v` flag. As a string because the literal does
// not compile at our target. Unlike `emojiOnlyCount`, it refuses a bare "❤" (no variation selector),
// so one emoji cannot be stored under two spellings.
const singleEmoji = new RegExp('^\\p{RGI_Emoji}$', 'v');

export const isSingleEmoji = (text: string) => singleEmoji.test(text);

const stickerIdOf = (key: string) => {
  const parsed = parseReactionKey(key);
  return parsed?.kind === 'sticker' ? parsed.cosmeticId : null;
};

/** Adds or takes back the caller's own reaction. Setting the state it already has does nothing. */
export async function setChatReaction({
  messageId,
  reaction,
  active,
  user,
  features,
}: SetChatReactionInput & {
  user: { id: number; muted?: boolean; isModerator?: boolean };
  features: { chatReactions: boolean; stickers: boolean };
}) {
  const stickerId = stickerIdOf(reaction);
  // Rebuilt, never the caller's text: `sticker:07` parses to sticker 7 and would be a second row.
  const key = stickerId ? formatStickerReactionKey(stickerId) : reaction;

  const chatId = active
    ? await addReaction({ messageId, key, stickerId, user, features })
    : await takeBackReaction({ messageId, key, userId: user.id });

  if (chatId !== null) {
    const signal: ChatReactionSignal = {
      chatId,
      messageId,
      userId: user.id,
      reaction: key,
      active,
    };
    withSignals(() =>
      signalsFetch(
        `${env.SIGNALS_ENDPOINT}/groups/chat:${chatId}/signals/${SignalMessages.ChatMessageReaction}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(signal),
        }
      )
    ).catch(() => undefined);
  }

  return { messageId, reaction: key, active };
}

/** The chat the reaction was added in, or null when it was already there. */
async function addReaction({
  messageId,
  key,
  stickerId,
  user,
  features,
}: {
  messageId: number;
  key: string;
  stickerId: number | null;
  user: { id: number; muted?: boolean; isModerator?: boolean };
  features: { chatReactions: boolean; stickers: boolean };
}) {
  if (!features.chatReactions) throw throwAuthorizationError('This feature is not available');
  if (user.muted || (await isAccountMuted(user.id, !!user.muted)))
    throw throwAuthorizationError('You cannot react while your account is muted');

  const [message] = await dbWrite.$queryRaw<
    {
      chatId: number;
      authorId: number;
      createdAt: Date;
      status: ChatMemberStatus | null;
      clearedAt: Date | null;
    }[]
  >`
    SELECT m."chatId", m."userId" AS "authorId", m."createdAt", cm.status, cm."clearedAt"
    FROM "ChatMessage" m
    LEFT JOIN "ChatMember" cm ON cm."chatId" = m."chatId" AND cm."userId" = ${user.id}
    WHERE m.id = ${messageId} AND m."deletedAt" IS NULL
  `;
  // One answer for every message the caller cannot see, so it says nothing about other chats.
  if (
    !message ||
    message.status !== ChatMemberStatus.Joined ||
    !inReadWindow(
      memberReadWindow({ status: message.status, clearedAt: message.clearedAt }),
      message.createdAt
    )
  )
    throw throwNotFoundError(`No message found for ID (${messageId})`);
  if (message.authorId === -1) throw throwBadRequestError('You cannot react to this message');

  await throwIfBlockedEitherWay({
    userId: user.id,
    otherUserId: message.authorId,
    isModerator: user.isModerator,
  });

  if (stickerId) await assertCanUseSticker({ stickerId, userId: user.id, features });
  else if (!isSingleEmoji(key)) throw throwBadRequestError('That is not an emoji or a sticker');

  const mine = await dbWrite.$queryRaw<{ reaction: string }[]>`
    SELECT reaction FROM "ChatMessageReaction"
    WHERE "messageId" = ${messageId} AND "userId" = ${user.id} AND "removedAt" IS NULL
  `;
  if (mine.some((x) => x.reaction === key)) return null;
  if (mine.length >= MAX_CHAT_REACTIONS_PER_MESSAGE)
    throw throwBadRequestError(
      `You can add up to ${MAX_CHAT_REACTIONS_PER_MESSAGE} reactions to a message`
    );

  const now = new Date();
  // The WHERE keeps a concurrent double tap silent: the second write changes no row.
  const added = await dbWrite.$queryRaw<{ messageId: number }[]>`
    INSERT INTO "ChatMessageReaction" ("messageId", "userId", reaction, "createdAt")
    VALUES (${messageId}, ${user.id}, ${key}, ${now})
    ON CONFLICT ("messageId", "userId", reaction)
    DO UPDATE SET "removedAt" = NULL, "createdAt" = EXCLUDED."createdAt"
    WHERE "ChatMessageReaction"."removedAt" IS NOT NULL
    RETURNING "messageId"
  `;
  return added.length ? message.chatId : null;
}

async function assertCanUseSticker({
  stickerId,
  userId,
  features,
}: {
  stickerId: number;
  userId: number;
  features: { stickers: boolean };
}) {
  const owned = features.stickers ? await getOwnedStickerCosmetics(userId) : [];
  if (
    !owned.some((x) => x.id === stickerId) ||
    // Holdings are revoked only after a takedown's refunds have run.
    (await getWithheldCosmeticIds([stickerId], dbWrite)).has(stickerId)
  )
    throw throwBadRequestError('You cannot use that sticker');
}

/**
 * The chat the reaction was taken back in, or null when there was none. Checks only that the row is the
 * caller's: a mute, a block, leaving the chat or the flag being off must not trap a reaction.
 */
async function takeBackReaction({
  messageId,
  key,
  userId,
}: {
  messageId: number;
  key: string;
  userId: number;
}) {
  const [row] = await dbWrite.$queryRaw<{ chatId: number }[]>`
    UPDATE "ChatMessageReaction" r SET "removedAt" = ${new Date()}
    FROM "ChatMessage" m
    WHERE m.id = r."messageId" AND r."messageId" = ${messageId} AND r."userId" = ${userId}
      AND r.reaction = ${key} AND r."removedAt" IS NULL
    RETURNING m."chatId"
  `;
  return row?.chatId ?? null;
}

/**
 * Active reactions by message, oldest first, without stickers no holder may show. `before` is the end
 * of the reader's window: someone who left must not see who reacted to old messages since.
 */
export async function getChatReactions({
  messageIds,
  before,
}: {
  messageIds: number[];
  before?: Date;
}) {
  const byMessage = new Map<number, ChatReaction[]>();
  if (!messageIds.length) return byMessage;

  // The primary, as the messages are: a refetch right after reacting must not drop the reaction.
  const rows = await dbWrite.$queryRaw<(ChatReaction & { messageId: number })[]>`
    SELECT "messageId", "userId", reaction FROM "ChatMessageReaction"
    WHERE "messageId" IN (${Prisma.join(messageIds)}) AND "removedAt" IS NULL
      ${before ? Prisma.sql`AND "createdAt" < ${before}` : Prisma.empty}
    ORDER BY "createdAt", "userId"
  `;
  const withheld = await getWithheldCosmeticIds(
    rows.flatMap((x) => stickerIdOf(x.reaction) ?? []),
    dbWrite
  );

  for (const { messageId, userId, reaction } of rows) {
    const stickerId = stickerIdOf(reaction);
    if (stickerId && withheld.has(stickerId)) continue;
    const list = byMessage.get(messageId);
    if (list) list.push({ userId, reaction });
    else byMessage.set(messageId, [{ userId, reaction }]);
  }
  return byMessage;
}

import dayjs from '~/shared/utils/dayjs';
import { withMaskedChatContent, type MaskedText } from '~/server/services/profanity-mask.service';
import type { Prisma } from '@prisma/client';
import { uniq } from 'lodash-es';
import { find as findLinks } from 'linkifyjs';
import { chatLinkifyOptions } from '~/components/Chat/util';
import { serverDomainMap } from '~/server/utils/server-domain';
import { getOwnHosts } from '~/utils/current-domain-href';
import { env } from '~/env/server';
import { constants } from '~/server/common/constants';
import { SignalMessages } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import type { CreateChatInput, CreateMessageInput } from '~/server/schema/chat.schema';
import { DEFAULT_CHAT_SETTINGS, resolveDmPolicy } from '~/server/schema/chat.schema';
import {
  chatReferenceMessageSelect,
  latestChat,
  singleChatSelect,
} from '~/server/selectors/chat.selector';
import { getChatRedesignRecipients } from '~/server/services/chat-redesign-recipients.service';
import { BlockedByUsers, BlockedUsers } from '~/server/services/user-preferences.service';
import { getUserSettings } from '~/server/services/user.service';
import { withSignals } from '~/server/signals/wrapper';
import { decideDmRouting, inReadWindow, memberPreviewWindow } from '~/server/utils/chat';
import { normalizeChatName, resolveChatIdentity } from '~/server/utils/chat-group';
import { REDIS_KEYS, REDIS_SYS_KEYS } from '~/server/redis/client';
import { truncateAuditValue, type ChatAuditRow } from '~/server/common/chat-audit.constants';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import { safeUnfurl } from '~/server/utils/safe-unfurl';
import {
  throwOnBlockedLinkDomain,
  throwOnBlockedMessagePattern,
} from '~/server/services/blocklist.service';
import { getOwnedStickerCosmetics } from '~/server/services/cosmetic.service';
import { createLimiter } from '~/server/utils/rate-limiting';
import { throwUsageLimited } from '~/server/utils/rate-limit-error';
import { resolveUsageLimit } from '~/server/services/usage-limit-config.service';
import { NEW_ACCOUNT_DAYS } from '~/shared/constants/usage-limits';
import { resolveStickerTokens, stripStickerTokens } from '~/shared/utils/sticker-token';
import { MAX_CHAT_MEMBERS } from '~/shared/utils/chat';
import { ChatMemberStatus, ChatMessageType, UserEngagementType } from '~/shared/utils/prisma/enums';
import type { ChatAllMessages, ChatCreateChat } from '~/types/router';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import { memorializedAmong } from '~/server/services/memorial.service';

export const maxChats = 1000;
export const maxChatsPerDay = 10;
export const maxUsersPerChat = MAX_CHAT_MEMBERS;

// Hourly message limits, stricter for new accounts: `chat.messages-hourly` and
// `chat.messages-hourly-new-account` in the usage-limit registry.
const MESSAGE_WINDOW_SECONDS = 60 * 60;
const messageLimiter = createLimiter({
  counterStore: 'cache',
  counterKey: REDIS_KEYS.COUNTERS.CHAT_MESSAGES,
  limitKey: REDIS_SYS_KEYS.LIMITS.CHAT_MESSAGES,
  fetchCount: async () => 0,
  refetchInterval: MESSAGE_WINDOW_SECONDS,
});

/**
 * Split recipients by `decideDmRouting`: `refused` are dropped from the chat
 * entirely, `filtered` join it but land in Requests.
 */
const evaluateDmPolicies = async ({
  userId,
  recipientIds,
}: {
  userId: number;
  recipientIds: number[];
}) => {
  const refused = new Set<number>();
  const filtered = new Set<number>();
  if (!recipientIds.length) return { refused, filtered };

  const [recipientSettings, sender, follows] = await Promise.all([
    Promise.all(recipientIds.map((id) => getUserSettings(id))),
    dbRead.user.findUnique({ where: { id: userId }, select: { createdAt: true } }),
    dbRead.userEngagement.findMany({
      where: {
        type: UserEngagementType.Follow,
        OR: [
          { userId: { in: recipientIds }, targetUserId: userId },
          { userId, targetUserId: { in: recipientIds } },
        ],
      },
      select: { userId: true, targetUserId: true },
    }),
  ]);

  const followsSender = new Set(
    follows.filter((f) => f.targetUserId === userId).map((f) => f.userId)
  );
  const followedBySender = new Set(
    follows.filter((f) => f.userId === userId).map((f) => f.targetUserId)
  );
  const senderIsNew = !!sender && dayjs().diff(dayjs(sender.createdAt), 'day') < NEW_ACCOUNT_DAYS;

  // @ai: delete this gate (and `getChatRedesignRecipients`) when chat-redesign ramps to
  // public. Until then the `following` default only applies to recipients who can see
  // Requests; the old list has no such tab and would just lose the badge for strangers.
  const unsetIds = recipientIds.filter((_, i) => !recipientSettings[i]?.chat?.dmPolicy);
  const redesignIds = await getChatRedesignRecipients({
    recipientIds: unsetIds,
    earlyAdopters: new Set(
      recipientIds.filter((_, i) => recipientSettings[i]?.isEarlyAdopter === true)
    ),
  });

  recipientIds.forEach((recipientId, i) => {
    const settings = recipientSettings[i] ?? {};
    const fallback = redesignIds.has(recipientId)
      ? DEFAULT_CHAT_SETTINGS.dmPolicy ?? 'following'
      : 'everyone';
    const routing = decideDmRouting({
      policy: resolveDmPolicy(settings, fallback),
      holdNewAccounts:
        settings.chat?.holdNewAccounts ?? DEFAULT_CHAT_SETTINGS.holdNewAccounts ?? false,
      senderIsNew,
      recipientFollowsSender: followsSender.has(recipientId),
      senderFollowsRecipient: followedBySender.has(recipientId),
    });

    if (routing === 'refuse') refused.add(recipientId);
    else if (routing === 'filter') filtered.add(recipientId);
  });

  return { refused, filtered };
};

/**
 * Who out of `recipientIds` may actually be pulled into a conversation with
 * `userId`, and which of them land in Requests rather than an inbox. Shared by
 * chat creation and by adding members to an existing group, so a group invite
 * cannot be used to route around a block or a DM policy that a new chat would
 * have honoured.
 */
export const resolveChatRecipients = async ({
  userId,
  recipientIds,
  isModerator,
}: {
  userId: number;
  recipientIds: number[];
  isModerator?: boolean;
}) => {
  const blockedUsers = await Promise.all([
    BlockedUsers.getCached({ userId }),
    BlockedByUsers.getCached({ userId }),
  ]);
  const blockedUserIds = new Set(blockedUsers.flat().map((u) => u.id));
  let allowed = recipientIds.filter((u) => u !== userId && !blockedUserIds.has(u));
  // No new chats to a memorialized account, moderators included: nobody can read them.
  const memorialized = await memorializedAmong(allowed);
  if (memorialized.size) allowed = allowed.filter((u) => !memorialized.has(u));

  // Apply each recipient's DM policy (mods bypass). Only `nobody` refuses; a
  // sender who fails a `following`/`mutuals` policy still gets a chat, it just
  // lands in the recipient's Requests instead of their inbox.
  let filteredIds = new Set<number>();
  if (!isModerator && allowed.length) {
    const { refused, filtered } = await evaluateDmPolicies({ userId, recipientIds: allowed });
    if (refused.size) allowed = allowed.filter((u) => !refused.has(u));
    filteredIds = filtered;
  }

  return { allowed, filteredIds };
};

/**
 * A group name is user-authored text shown to every member, so it goes through
 * the same blocklists as a message rather than being trusted because it is short.
 */
export const assertChatNameAllowed = async (name: string | null) => {
  if (!name) return;
  await throwOnBlockedLinkDomain(name);
  await throwOnBlockedMessagePattern(name);
};

/**
 * Tell every side of a conversation that its membership moved.
 *
 * The payload is the chat id and nothing else. Member rows are per-recipient —
 * `scopeMemberPrivacy` scrubs another member's `filteredAt`, `pinnedAt` and
 * read receipt out of a query result — and a group broadcast has one body for
 * everyone, so shipping the rows here would hand each member the fields the
 * query deliberately withholds. Recipients refetch instead.
 *
 * `userIds` names people the group broadcast cannot reach: someone just removed
 * (their signals group membership is already gone) or just invited (they only
 * join the group on accept).
 */
export const signalChatMembersUpdated = async ({
  chatId,
  userIds = [],
}: {
  chatId: number;
  userIds?: number[];
}) => {
  const body = JSON.stringify({ chatId });
  const urls = [
    `${env.SIGNALS_ENDPOINT}/groups/chat:${chatId}/signals/${SignalMessages.ChatMembersUpdated}`,
    ...uniq(userIds).map(
      (uid) => `${env.SIGNALS_ENDPOINT}/users/${uid}/signals/${SignalMessages.ChatMembersUpdated}`
    ),
  ];

  await Promise.all(
    urls.map((url) =>
      withSignals(() =>
        outboundFetch(url, {
          timeoutMs: 10_000,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        })
      ).catch(() => undefined)
    )
  );
};

/**
 * Trims each chat's `latestChat` preview to what the caller may read. The
 * selector cannot be scoped per member, and only a Left or Kicked caller needs
 * their exit time read, so that is one extra query for those chats alone.
 */
export async function scopeChatPreviews<
  T extends {
    id: number;
    messages: { createdAt: Date }[];
    chatMembers: { userId: number; status: ChatMemberStatus; clearedAt: Date | null }[];
  }
>(chats: T[], userId: number): Promise<T[]> {
  const exited = chats
    .filter((chat) => {
      const status = chat.chatMembers.find((cm) => cm.userId === userId)?.status;
      return status === ChatMemberStatus.Left || status === ChatMemberStatus.Kicked;
    })
    .map((chat) => chat.id);
  // A replica that lags a fresh exit returns no time, which withholds the preview.
  const exits = exited.length
    ? await dbRead.chatMember.findMany({
        where: { userId, chatId: { in: exited } },
        select: { chatId: true, leftAt: true, kickedAt: true },
      })
    : [];
  const exitByChat = new Map(exits.map((e) => [e.chatId, e]));
  return chats.map((chat) => {
    const me = chat.chatMembers.find((cm) => cm.userId === userId);
    const window = memberPreviewWindow(me && { ...me, ...exitByChat.get(chat.id) });
    return {
      ...chat,
      messages: chat.messages.filter((msg) => inReadWindow(window, msg.createdAt)),
    };
  });
}

export const upsertChat = async ({
  userIds,
  isGroup,
  name,
  isModerator,
  isSupporter,
  userId,
}: CreateChatInput & { userId: number; isModerator?: boolean; isSupporter?: boolean }) => {
  const { allowed, filteredIds } = await resolveChatRecipients({
    userId,
    recipientIds: uniq(userIds),
    isModerator,
  });

  // If every requested recipient was dropped (blocked, or not accepting chat),
  // there is no one to talk to — surface a friendly error instead of silently
  // creating a chat that only contains the creator.
  if (allowed.length === 0) {
    throw throwBadRequestError('This user is not accepting chat requests');
  }

  userIds = [userId, ...allowed];
  const identity = resolveChatIdentity({ userIds, isGroup });
  const chatName = identity.isGroup ? normalizeChatName(name) : null;
  await assertChatNameAllowed(chatName);

  // A group's identity is its row id, so it never dedupes: asking for a group
  // with people you already have a group with is a request for a second group.
  const existing = identity.hash
    ? await dbWrite.chat.findFirst({
        where: { hash: identity.hash },
        select: {
          ...singleChatSelect,
          ...latestChat,
        },
      })
    : null;

  if (!!existing) {
    // Re-opening a chat still has to respect the recipient's policy. Returning
    // here without stamping `filteredAt` let anyone who had ever messaged you
    // walk back into your inbox, which made the policy a one-time check rather
    // than a standing one.
    // Only ever mark a membership that is still open. Writing `status` here as
    // well would let a sender undo a kick, an ignore or a leave, and would demote
    // an accepted thread the recipient never left — the opposite of the promise
    // that a policy change is not retroactive. `filteredAt` alone is what the
    // rail buckets on.
    const toFilter = existing.chatMembers.filter(
      (cm) => filteredIds.has(cm.userId) && !cm.filteredAt && cm.status === ChatMemberStatus.Invited
    );
    if (toFilter.length) {
      const filteredAt = new Date();
      await dbWrite.chatMember.updateMany({
        where: { id: { in: toFilter.map((cm) => cm.id) } },
        data: { filteredAt },
      });
      for (const cm of toFilter) cm.filteredAt = filteredAt;
    }

    // The preview rides along on `latestChat` unfiltered; re-opening must not
    // hand back a message the caller may not read.
    const [scoped] = await scopeChatPreviews([existing], userId);
    return scoped;
  }

  const canBypassLimits = isModerator || isSupporter;

  const totalForUser = await dbWrite.chat.count({
    where: { ownerId: userId },
  });

  if (totalForUser >= maxChats && !canBypassLimits) {
    throw throwBadRequestError(`Cannot have more than ${maxChats} chats`);
  }

  // - limit chats per day, resetting at beginning of each day (not rolling)
  const totalTodayForUser = await dbWrite.chat.count({
    where: { ownerId: userId, createdAt: { gte: dayjs().startOf('date').toDate() } },
  });

  if (totalTodayForUser >= maxChatsPerDay && !canBypassLimits) {
    throw throwBadRequestError(`Cannot create more than ${maxChatsPerDay} chats per day`);
  }

  const usersExist = await dbRead.user.count({
    where: { id: { in: userIds } },
  });

  if (usersExist !== userIds.length) {
    // could probably tell them which users here
    throw throwBadRequestError(
      `Some requested users do not exist (${usersExist}/${userIds.length})`
    );
  }

  const createdChat = await dbWrite.$transaction(async (tx) => {
    const newChat = await tx.chat.create({
      data: {
        hash: identity.hash,
        ownerId: userId,
        isGroup: identity.isGroup,
        name: chatName,
      },
      select: { id: true, createdAt: true },
    });

    await tx.chatMember.createMany({
      data: userIds.map((u) => ({
        userId: u,
        chatId: newChat.id,
        isOwner: u === userId,
        status: u === userId || isModerator ? ChatMemberStatus.Joined : ChatMemberStatus.Invited,
        joinedAt: u === userId || isModerator ? newChat.createdAt : undefined,
        filteredAt: filteredIds.has(u) ? newChat.createdAt : undefined,
      })),
    });

    return newChat;
  });

  if (isModerator) {
    for (const cmId of userIds) {
      withSignals(() =>
        outboundFetch(`${env.SIGNALS_ENDPOINT}/users/${cmId}/groups`, {
          timeoutMs: 10_000,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(`chat:${createdChat.id}`),
        })
      ).catch(() => undefined);
    }
  } else {
    // - add self to group
    withSignals(() =>
      outboundFetch(`${env.SIGNALS_ENDPOINT}/users/${userId}/groups`, {
        timeoutMs: 10_000,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(`chat:${createdChat.id}`),
      })
    ).catch(() => undefined);
  }

  // I don't like the idea of querying after an insert, but it's just easier than merging all the data together
  const insertedChat = await dbWrite.chat.findFirst({
    where: {
      id: createdChat.id,
    },
    select: {
      ...singleChatSelect,
      ...latestChat,
    },
  });
  if (!insertedChat) {
    throw throwBadRequestError('Chat creation failed.');
  }

  if (isModerator) {
    withSignals(() =>
      fetch(
        `${env.SIGNALS_ENDPOINT}/groups/chat:${insertedChat.id}/signals/${SignalMessages.ChatNewRoom}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(insertedChat as ChatCreateChat),
        }
      )
    ).catch(() => undefined);
  } else {
    // - sending new chat room signal without being part of the group
    for (const cmId of userIds) {
      withSignals(() =>
        fetch(`${env.SIGNALS_ENDPOINT}/users/${cmId}/signals/${SignalMessages.ChatNewRoom}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(insertedChat as ChatCreateChat),
        })
      ).catch(() => undefined);
    }
  }

  return insertedChat;
};

/**
 * The 1:1 chat for a Creator Services deal, opened when the seller accepts.
 *
 * Accepting is the seller's consent to talk to this buyer, so the recipients' DM policies and the
 * chat caps do not apply to this pair. A block still does: the deal refuses to be requested or
 * accepted across one, and this refuses again rather than trusting that it was checked.
 */
export const upsertDealChat = async ({
  sellerId,
  buyerId,
}: {
  sellerId: number;
  buyerId: number;
}) => {
  const [blocked, blockedBy] = await Promise.all([
    BlockedUsers.getCached({ userId: sellerId }),
    BlockedByUsers.getCached({ userId: sellerId }),
  ]);
  if ([...blocked, ...blockedBy].some((user) => user.id === buyerId))
    throw throwBadRequestError('Unable to open a chat for this deal');

  const userIds = [sellerId, buyerId];
  const identity = resolveChatIdentity({ userIds, isGroup: false });
  const existing = identity.hash
    ? await dbWrite.chat.findFirst({ where: { hash: identity.hash }, select: { id: true } })
    : null;

  if (existing) {
    // Lift the Requests filter for both: neither should have to accept a chat the deal opened.
    await dbWrite.chatMember.updateMany({
      where: { chatId: existing.id, userId: { in: userIds }, filteredAt: { not: null } },
      data: { filteredAt: null },
    });
    return existing;
  }

  const created = await dbWrite.$transaction(async (tx) => {
    const chat = await tx.chat.create({
      data: { hash: identity.hash, ownerId: sellerId, isGroup: false, name: null },
      select: { id: true, createdAt: true },
    });
    await tx.chatMember.createMany({
      data: userIds.map((userId) => ({
        userId,
        chatId: chat.id,
        isOwner: userId === sellerId,
        status: ChatMemberStatus.Joined,
        joinedAt: chat.createdAt,
      })),
    });
    return chat;
  });

  for (const userId of userIds)
    withSignals(() =>
      outboundFetch(`${env.SIGNALS_ENDPOINT}/users/${userId}/groups`, {
        timeoutMs: 10_000,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(`chat:${created.id}`),
      })
    ).catch(() => undefined);

  return { id: created.id };
};

type SignalledMessage = Omit<ChatAllMessages[number], 'maskedContent'> & {
  maskedContent?: MaskedText;
};

// Carries the masked copy like a `getInfiniteMessages` item, computing it unless the caller has
// (`masked`: with the flag off a masked message carries no copy, so its absence cannot say so).
// Never rejects: most callers do not await it, and a signal is best-effort.
const signalNewMessage = async (
  chatId: number,
  message: SignalledMessage,
  { masked = false }: { masked?: boolean } = {}
) => {
  const payload =
    masked || message?.maskedContent !== undefined
      ? message
      : (await withMaskedChatContent([message]).catch(() => [message]))[0];
  return withSignals(() =>
    fetch(
      `${env.SIGNALS_ENDPOINT}/groups/chat:${chatId}/signals/${SignalMessages.ChatNewMessage}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    )
  ).catch(() => undefined);
};

/**
 * Moves an Invited sender to Joined and writes the "joined" notice, inside the
 * send's transaction so the notice takes the lower id. Guarded on Invited: a
 * concurrent first send posts no second notice, and a member kicked or gone
 * since the caller's read is refused rather than rejoined.
 */
async function joinInvitedSender(
  tx: Prisma.TransactionClient,
  { chatId, memberId, username }: { chatId: number; memberId: number; username: string }
) {
  const notice = await joinChatMember(tx, {
    chatId,
    memberId,
    username,
    from: ChatMemberStatus.Invited,
  });
  if (notice) return notice;
  const now = await tx.chatMember.findUnique({
    where: { id: memberId },
    select: { status: true },
  });
  if (now?.status !== ChatMemberStatus.Joined)
    throw throwBadRequestError(`Unable to post in this chat`);
  return null;
}

/**
 * After a join commits: into the realtime group first, so the joiner receives
 * their own notice, then the notice. Awaited, because clients append in arrival
 * order and anything sent after it must land after it.
 */
export async function signalJoined({
  chatId,
  userId,
  notice,
}: {
  chatId: number;
  userId: number;
  notice: SignalledMessage;
}) {
  await withSignals(() =>
    outboundFetch(`${env.SIGNALS_ENDPOINT}/users/${userId}/groups`, {
      timeoutMs: 10_000,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(`chat:${chatId}`),
    })
  ).catch(() => undefined);
  await signalNewMessage(chatId, notice);
}

/**
 * The status changes a member may make to their own row. Kicked is the owner's
 * call and Invited is only ever set by an invite, so neither is reachable here.
 */
const SELF_STATUS_CHANGES: Partial<Record<ChatMemberStatus, readonly ChatMemberStatus[]>> = {
  [ChatMemberStatus.Invited]: [ChatMemberStatus.Joined, ChatMemberStatus.Ignored],
  [ChatMemberStatus.Joined]: [ChatMemberStatus.Left, ChatMemberStatus.Ignored],
  // "Unarchive" and "Rejoin": both undo the member's own choice.
  [ChatMemberStatus.Ignored]: [ChatMemberStatus.Joined],
  [ChatMemberStatus.Left]: [ChatMemberStatus.Joined],
};

export const canSetOwnChatStatus = (from: ChatMemberStatus, to: ChatMemberStatus) =>
  SELF_STATUS_CHANGES[from]?.includes(to) ?? false;

/**
 * Joins a member and writes the "joined" notice. Guarded on `from`, the status
 * the caller read: returns null, writing nothing, when the row has moved since.
 */
export async function joinChatMember(
  tx: Prisma.TransactionClient,
  {
    chatId,
    memberId,
    username,
    from,
  }: { chatId: number; memberId: number; username: string; from: ChatMemberStatus }
) {
  const joinedAt = new Date();
  const { count } = await tx.chatMember.updateMany({
    where: { id: memberId, status: from },
    // Accepting is what ends a request; leaving the mark set would strand the
    // conversation in Requests forever.
    data: { status: ChatMemberStatus.Joined, joinedAt, filteredAt: null },
  });
  if (count === 0) return null;
  return tx.chatMessage.create({
    data: {
      chatId,
      userId: -1,
      contentType: ChatMessageType.Markdown,
      content: `${username} joined`,
      createdAt: joinedAt,
    },
    include: { referenceMessage: { select: chatReferenceMessageSelect } },
  });
}

/**
 * Create a message (direct)
 */
export const createMessage = async ({
  userId,
  muted,
  isModerator,
  chatId,
  content,
  contentType,
  referenceMessageId,
}: CreateMessageInput & {
  userId: number;
  muted?: boolean;
  isModerator?: boolean;
}) => {
  const chat = await dbWrite.chat.findFirst({
    where: {
      id: chatId,
      // chatMembers: { some: { userId } } // TODO if enabling, remove "includes" check below
    },
    select: {
      chatMembers: {
        select: {
          id: true,
          userId: true,
          status: true,
          isOwner: true,
          clearedAt: true,
          filteredAt: true,
          user: {
            select: {
              isModerator: true,
              username: true,
            },
          },
        },
      },
    },
  });

  if (!chat) {
    throw throwBadRequestError(`Could not find chat with id: (${chatId})`);
  }

  if (userId !== -1) {
    const thisMember = chat.chatMembers.find((cm) => cm.userId === userId);
    if (!thisMember) {
      throw throwBadRequestError(`Not a member of this chat`);
    }
    if (!['Invited', 'Joined'].includes(thisMember.status)) {
      throw throwBadRequestError(`Unable to post in this chat`);
    }

    if (muted) {
      const owner = chat.chatMembers.find((cm) => cm.isOwner === true);
      const isModeratorChat = owner?.user?.isModerator === true;
      if (!isModeratorChat) {
        throw throwBadRequestError(`Unable to post in this chat`);
      }
    }

    // let moderators chat with users who blocked them, otherwise check if every member blocked the user and prevent the message
    if (!isModerator) {
      const otherMembers = chat.chatMembers.filter((cm) => cm.userId !== userId);
      const blockedUsers = await Promise.all([
        BlockedUsers.getCached({ userId }),
        BlockedByUsers.getCached({ userId }),
      ]);
      const blockedUserIds = [...new Set(blockedUsers.flat().map((u) => u.id))];
      const blockedByAll = otherMembers.every((cm) => blockedUserIds.includes(cm.userId));
      if (blockedByAll) {
        throw throwBadRequestError(`Unable to post in this chat`);
      }
    }
  }

  if (referenceMessageId) {
    // Scoped to THIS chat. Existence alone let a caller quote any message id in
    // the database, and the reply's stored reference is now joined and returned
    // to them — so an unscoped check hands back the content of other people's
    // conversations.
    const existingReference = await dbWrite.chatMessage.count({
      where: { id: referenceMessageId, chatId, deletedAt: null },
    });
    if (existingReference === 0) {
      throw throwBadRequestError(`Reference message does not exist: (${referenceMessageId})`);
    }
  }

  // The client's `:slug:` resolution is optimistic; this is the authority.
  if (userId !== -1) {
    const owned = await getOwnedStickerCosmetics(userId);
    const ownedIds = new Set(owned.map((x) => x.id));
    const ownedBySlug = new Map<string, number>();
    for (const sticker of owned)
      if (!ownedBySlug.has(sticker.slug)) ownedBySlug.set(sticker.slug, sticker.id);

    content = resolveStickerTokens(content, {
      resolveSlug: (slug) => ownedBySlug.get(slug),
      isOwnedId: (id) => ownedIds.has(id),
    }).trim();

    if (!content.length) {
      throw throwBadRequestError('Message cannot be empty');
    }
  }

  // Enforce blocklists and rate limits on message content
  if (userId !== -1 && !isModerator) {
    // Sticker tokens are stripped, not split around: `fu:sticker:1:ck` must still read as one word.
    const scannableContent = stripStickerTokens(content);
    await throwOnBlockedLinkDomain(scannableContent);
    await throwOnBlockedMessagePattern(scannableContent);

    const user = await dbRead.user.findUnique({
      where: { id: userId },
      select: { createdAt: true },
    });
    const subject = { id: userId, createdAt: user?.createdAt };
    const [newAccount, normal] = await Promise.all([
      resolveUsageLimit('chat.messages-hourly-new-account', subject),
      resolveUsageLimit('chat.messages-hourly', subject),
    ]);
    const { id, limit } = newAccount.applies
      ? { id: 'chat.messages-hourly-new-account' as const, limit: newAccount.limit }
      : { id: 'chat.messages-hourly' as const, limit: normal.limit };
    const count = await messageLimiter.increment(userId.toString());
    if (count > limit) {
      // The counter's window starts at the first send; its time left isn't read, so the whole
      // window is the most a caller could wait.
      throwUsageLimited(
        id,
        MESSAGE_WINDOW_SECONDS,
        'You are sending messages too quickly. Please try again later.',
        { limit, used: count - 1, windowSeconds: MESSAGE_WINDOW_SECONDS }
      );
    }
  }

  // Sending is joining: an API client never sees the Join button.
  const sender = userId !== -1 ? chat.chatMembers.find((cm) => cm.userId === userId) : undefined;
  // Only a join needs the writes below to roll back together; every other send skips the transaction.
  const inTx = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    sender?.status === ChatMemberStatus.Invited ? dbWrite.$transaction(fn) : fn(dbWrite);
  const { resp, joinNotice } = await inTx(async (tx) => {
    const joinNotice =
      sender?.status === ChatMemberStatus.Invited
        ? await joinInvitedSender(tx, {
            chatId,
            memberId: sender.id,
            username: sender.user.username ?? `User ${userId}`,
          })
        : null;
    // The join runs first, so a refused join leaves none of the writes below.

    // Answering a request accepts it. Without this the sender's reply left their
    // own membership marked, so the conversation stayed in their Requests tab with
    // no way out but the Accept button they had already implicitly used.
    if (sender?.filteredAt) {
      await tx.chatMember.update({ where: { id: sender.id }, data: { filteredAt: null } });
    }

    // Someone who deleted this conversation asked not to have it. The first
    // message that reaches them afterwards is a new approach, not a continuation,
    // so it re-enters the request flow regardless of their policy — the delete is
    // the stronger signal. Only the first: once they accept, later messages land
    // normally.
    if (userId !== -1 && !isModerator) {
      const clearedMembers = chat.chatMembers.filter(
        (cm) =>
          cm.userId !== userId &&
          !!cm.clearedAt &&
          !cm.filteredAt &&
          // Never reopen a membership the user closed: re-arming a Left, Kicked or
          // Ignored member would undo their own decision — or an owner's kick.
          (cm.status === ChatMemberStatus.Joined || cm.status === ChatMemberStatus.Invited)
      );
      for (const member of clearedMembers) {
        // findFirst, not count: this asks whether anything exists, and the answer
        // is permanently "yes" once they accept — `clearedAt` is never unset, so a
        // count would re-scan the whole conversation on every send forever.
        // Scoped to real messages: an embed or a "X left" system row landing after
        // the clear would otherwise consume the first-message slot and let the next
        // real approach skip Requests entirely.
        const since = await tx.chatMessage.findFirst({
          where: {
            chatId,
            createdAt: { gt: member.clearedAt as Date },
            deletedAt: null,
            userId: { not: -1 },
            contentType: { not: ChatMessageType.Embed },
          },
          select: { id: true },
        });
        if (since) continue;

        await tx.chatMember.update({
          where: { id: member.id },
          data: { filteredAt: new Date() },
        });
      }
    }

    const resp = await tx.chatMessage.create({
      data: { chatId, contentType, content, referenceMessageId, userId },
      // Same shape as a `getInfiniteMessages` item, so the optimistic push and the
      // signal payload both carry the quote a reply needs to render immediately.
      include: { referenceMessage: { select: chatReferenceMessageSelect } },
    });
    return { resp, joinNotice };
  });

  // The message is saved; a masking failure must not turn the send into an error.
  const [sent] = await withMaskedChatContent([resp]).catch(() => [resp]);
  if (joinNotice) await signalJoined({ chatId, userId, notice: joinNotice });
  signalNewMessage(chatId, sent, { masked: true });
  if (joinNotice) await signalChatMembersUpdated({ chatId, userIds: [userId] });

  if (userId !== -1) {
    const links = findLinks(content, chatLinkifyOptions(getOwnHosts(serverDomainMap)));
    for (let { href } of links) {
      if (!href) continue;
      try {
        const airMatch = href.match(constants.chat.airRegex);
        if (airMatch && airMatch.groups) {
          const { mId, mvId } = airMatch.groups;
          href = `${env.NEXTAUTH_URL}/models/${mId}?modelVersionId=${mvId}`;
        }

        if (/^(?:https?:\/\/)?image./.test(href)) {
          dbWrite.chatMessage
            .create({
              data: {
                chatId: chatId,
                content: JSON.stringify({ image: href, href }),
                contentType: ChatMessageType.Embed,
                userId: -1,
                referenceMessageId: resp.id,
              },
            })
            .then((embedResp) => {
              signalNewMessage(chatId, embedResp as SignalledMessage);
            });
        } else {
          safeUnfurl(href)
            .then(async (hrefData) => {
              const embedData = {
                title: hrefData.title ?? hrefData.open_graph?.title ?? null,
                description: hrefData.description ?? hrefData.open_graph?.description ?? null,
                image: hrefData.open_graph?.images?.[0]?.url ?? hrefData.favicon ?? null,
                href,
              };
              const embedMsg = JSON.stringify(embedData);

              const embedResp = await dbWrite.chatMessage.create({
                data: {
                  chatId,
                  content: embedMsg,
                  contentType: ChatMessageType.Embed,
                  userId: -1,
                  referenceMessageId: resp.id,
                },
                include: { referenceMessage: { select: chatReferenceMessageSelect } },
              });

              signalNewMessage(chatId, embedResp as SignalledMessage);
            })
            .catch(() => undefined);
        }
      } catch (e: unknown) {
        logToAxiom(
          {
            name: (e as Error)?.name,
            message: (e as Error)?.message,
            stack: (e as Error)?.stack,
            path: 'chat.createChat',
            user: userId,
          },
          'civitai-prod'
        );
      }
    }
  }

  // No masked copy of the sender's own text in the write response; viewers get theirs from the
  // signal and reads. A quoted message keeps its copy: the sender's client renders it from this.
  if (!sent) return sent;
  const { maskedContent: _ownCopy, ...reply } = sent as typeof sent & { maskedContent?: unknown };
  return reply;
};

/**
 * Overwrites a message's content and keeps the text it replaced in `ChatMessageEdit`, in ONE statement:
 * the history row and the edit land together or not at all. The row lock is taken inside it, so two
 * edits racing on the same message each record the version the other left rather than both recording
 * the same original. Returns the replaced text, or null when the message is gone or was deleted.
 */
export const editChatMessageContent = async ({
  messageId,
  editorId,
  content,
  editedAt,
}: {
  messageId: number;
  editorId: number;
  content: string;
  editedAt: Date;
}) => {
  const [row] = await dbWrite.$queryRaw<{ previousContent: string }[]>`
    WITH prev AS (
      SELECT id, content FROM "ChatMessage"
      WHERE id = ${messageId} AND "deletedAt" IS NULL
      FOR UPDATE
    ), history AS (
      INSERT INTO "ChatMessageEdit" ("messageId", "editorId", "previousContent", "createdAt")
      SELECT id, ${editorId}, content, ${editedAt} FROM prev
    )
    UPDATE "ChatMessage" m SET content = ${content}, "editedAt" = ${editedAt}
    FROM prev WHERE m.id = prev.id
    RETURNING prev.content AS "previousContent"
  `;
  return row?.previousContent ?? null;
};

/**
 * Hides a message from everyone in the chat and retains the row: the delete is recorded, so a report
 * filed against the thread afterwards still resolves to what was actually said. Authors delete their
 * own; moderators delete anyone's. A message already deleted is returned as is.
 */
export const deleteChatMessage = async ({
  messageId,
  actorId,
  isModerator,
  audit,
}: {
  messageId: number;
  actorId: number;
  isModerator?: boolean;
  audit: (event: ChatAuditRow) => Promise<unknown>;
}) => {
  const existing = await dbWrite.chatMessage.findFirst({
    where: { id: messageId },
    select: { id: true, userId: true, chatId: true, content: true, deletedAt: true },
  });

  if (!existing || (existing.userId !== actorId && !isModerator)) {
    throw throwNotFoundError(`No message found for ID (${messageId})`);
  }
  if (existing.deletedAt) return { messageId: existing.id, chatId: existing.chatId };

  await dbWrite.chatMessage.update({ where: { id: existing.id }, data: { deletedAt: new Date() } });

  const { value, truncated } = truncateAuditValue(existing.content);
  await audit({
    type: 'delete',
    chatId: existing.chatId,
    messageId: existing.id,
    actorId,
    subjectId: existing.userId,
    actorRole: existing.userId === actorId ? 'owner' : 'moderator',
    oldValue: value,
    newValue: '',
    truncated,
  }).catch(() => undefined);

  // Both sides need to drop it; without this the other participant keeps
  // rendering a message that no longer exists for anyone.
  withSignals(() =>
    fetch(
      `${env.SIGNALS_ENDPOINT}/groups/chat:${existing.chatId}/signals/${SignalMessages.ChatMessageDeleted}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: existing.id, chatId: existing.chatId }),
      }
    )
  ).catch(() => undefined);

  return { messageId: existing.id, chatId: existing.chatId };
};

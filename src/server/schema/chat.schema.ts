import { ChatMemberStatus, ChatMessageType, ChatNotifyLevel } from '~/shared/utils/prisma/enums';
import * as z from 'zod';
import { infiniteQuerySchema } from '~/server/schema/base.schema';
import { MAX_CHAT_MEMBERS, MAX_CHAT_MESSAGE_LENGTH } from '~/shared/utils/chat';
import { chatLayoutSlugs } from '~/shared/constants/chat-layout';
import { chatThemeSlugs } from '~/shared/constants/chat-theme';

export const MAX_CHAT_NAME_LENGTH = 60;

export type CreateChatInput = z.infer<typeof createChatInput>;
export const createChatInput = z.object({
  userIds: z.array(z.number()).max(MAX_CHAT_MEMBERS),
  // Omitted means "infer from the member count". Passing it lets a caller start
  // a group with two people, which is the only way to have two threads with the
  // same person.
  isGroup: z.boolean().optional(),
  name: z.string().trim().min(1).max(MAX_CHAT_NAME_LENGTH).optional(),
});

/** Rename a group. `null` (or blank) clears the name back to the member-list title. */
export type UpdateChatInput = z.infer<typeof updateChatInput>;
export const updateChatInput = z.object({
  chatId: z.number(),
  name: z.string().trim().max(MAX_CHAT_NAME_LENGTH).nullable(),
});

export type AddUsersInput = z.infer<typeof addUsersInput>;
export const addUsersInput = z.object({
  chatId: z.number(),
  userIds: z.array(z.number()).min(1).max(MAX_CHAT_MEMBERS),
});

export type ModifyUserInput = z.infer<typeof modifyUserInput>;
export const modifyUserInput = z.object({
  chatMemberId: z.number(),
  // Promotion only. `false` has no meaning on its own — a group without an admin
  // cannot be administered — so handing over is the only way to stop being one.
  isOwner: z.literal(true).optional(),
  isMuted: z.boolean().optional(),
  status: z.enum(ChatMemberStatus).optional(),
  lastViewedMessageId: z.number().optional(),
  notifyLevel: z.enum(ChatNotifyLevel).optional(),
  isPinned: z.boolean().optional(),
});

/**
 * Delete a conversation: stamps the caller's own `clearedAt` watermark. Rows are
 * retained — see `clearChatHandler`.
 */
export type ClearChatInput = z.infer<typeof clearChatInput>;
export const clearChatInput = z.object({
  chatId: z.number(),
});

// Per-chat read tracking for headless/agent (MCP) use. The website only exposes
// blanket markAllAsRead and a low-level modifyUser (which requires the caller to
// already know the latest message id). markChatRead resolves the caller's
// chatMember + latest message id server-side and marks just that one chat read.
export type MarkChatReadInput = z.infer<typeof markChatReadInput>;
export const markChatReadInput = z.object({
  chatId: z.number(),
});

export type CreateMessageInput = z.infer<typeof createMessageInput>;
export const createMessageInput = z.object({
  chatId: z.number(),
  content: z.string().min(1).max(MAX_CHAT_MESSAGE_LENGTH),
  contentType: z.enum(ChatMessageType).optional().default('Markdown'),
  referenceMessageId: z.number().optional(),
});

export type UpdateMessageInput = z.infer<typeof updateMessageInput>;
export const updateMessageInput = z.object({
  messageId: z.number(),
  // Was uncapped while `createMessageInput` capped at the same constant, so an
  // edit could grow a message past a limit the send path enforces.
  content: z.string().min(1).max(MAX_CHAT_MESSAGE_LENGTH),
});

export type DeleteMessageInput = z.infer<typeof deleteMessageInput>;
export const deleteMessageInput = z.object({
  messageId: z.number(),
});

export type GetInfiniteMessagesInput = z.infer<typeof getInfiniteMessagesInput>;
export const getInfiniteMessagesInput = infiniteQuerySchema.merge(
  z.object({
    chatId: z.number(),
    sortDirection: z.enum(['asc', 'desc']).optional().default('desc'),
    limit: z.coerce.number().min(1).max(200).default(50),
  })
);

/** Room for the longest standard emoji and for any sticker key. */
export const MAX_CHAT_REACTION_LENGTH = 64;

export type SetChatReactionInput = z.infer<typeof setChatReactionInput>;
export const setChatReactionInput = z.object({
  messageId: z.number(),
  /** An emoji, or `sticker:<cosmeticId>`. */
  reaction: z.string().min(1).max(MAX_CHAT_REACTION_LENGTH),
  active: z.boolean(),
});

export type GetMessageByIdInput = z.infer<typeof getMessageByIdInput>;
export const getMessageByIdInput = z.object({
  messageId: z.number(),
});

export type IsTypingInput = z.infer<typeof isTypingInput>;
export const isTypingInput = z.object({
  chatId: z.number(),
  userId: z.number(),
  isTyping: z.boolean(),
});
export type isTypingOutput = IsTypingInput & { username: string };

/**
 * Who is allowed to start a conversation with you. Anything other than
 * `everyone` sends non-qualifying senders to Requests rather than refusing
 * them — only `nobody` refuses outright.
 */
export type ChatDmPolicy = z.infer<typeof chatDmPolicy>;
export const chatDmPolicy = z.enum(['everyone', 'following', 'mutuals', 'nobody']);

export type UserSettingsChat = z.infer<typeof userSettingsChat>;
export const userSettingsChat = z.object({
  muteSounds: z.boolean().optional(),
  acknowledged: z.boolean().optional(),
  replaceBadWords: z.boolean().optional(),
  dmPolicy: chatDmPolicy.optional(),
  holdNewAccounts: z.boolean().optional(),
  theme: z.enum(chatThemeSlugs).optional(),
  layout: z.enum(chatLayoutSlugs).optional(),
});

/**
 * Default chat settings used when a user has none stored. Shared by the
 * `chat.getUserSettings` resolver AND the `_app` SSR bootstrap seed so the
 * seeded `initialData` is byte-identical to the resolver output (#2471 gotcha)
 * — a drift here would mismatch the primed cache and force the bootstrap
 * refetch the seed exists to cut. Leaf module (zod-only) so both the server
 * resolver and the client-bundled `_app` graph can import it safely.
 */
export const DEFAULT_CHAT_SETTINGS: UserSettingsChat = {
  muteSounds: false,
  replaceBadWords: false,
  acknowledged: false,
  dmPolicy: 'following',
  // Opt-in, not opt-out: the setting is only reachable behind `chatRedesign`, so
  // defaulting it on would filter inbound chats for users with no way to see or
  // change it. Revisit when the flag ramps.
  holdNewAccounts: false,
};

/**
 * Resolve a user's chat settings, substituting the shared default when absent.
 *
 * Deliberately does NOT backfill a partial stored blob — see the seed test. Every
 * reader defaults its own keys, which it has to anyway: a user who stored
 * settings before `dmPolicy` existed has no `dmPolicy` to read.
 */
export function resolveChatSettings(chat: UserSettingsChat | undefined): UserSettingsChat {
  return chat ?? DEFAULT_CHAT_SETTINGS;
}

/**
 * The recipient-side DM policy, reconciling the two places a user can express
 * "don't message me". `features.chat` predates `dmPolicy` and gates the whole
 * chat UI, not just inbound requests, so it is read as `nobody` here and left
 * alone otherwise. `fallback` applies only when no policy is stored, so a saved
 * choice always wins.
 */
export function resolveDmPolicy(
  settings: {
    chat?: UserSettingsChat;
    features?: Record<string, boolean>;
  },
  fallback: ChatDmPolicy
): ChatDmPolicy {
  if (settings.features?.chat === false) return 'nobody';
  return settings.chat?.dmPolicy ?? fallback;
}

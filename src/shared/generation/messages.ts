/**
 * Generator messages — mod-authored copy shown above the submit row. NOT a gate:
 * a message blocks nothing, and an untargeted one is generator-wide (an
 * untargeted gate would just be a broken rule).
 *
 * Stored under its own Redis field, so a build that predates this file ignores
 * it — a new value inside the gate-rules array would fail that build's parser.
 */

import { z } from 'zod';
import { targetBaseModels } from '~/shared/generation/gates';

import { safeInternalPath } from '~/utils/url-helpers';

/**
 * WHO sees the message. Multi-select, evaluated as a union; an empty list means
 * everyone. `members` / `nonMembers` are the coarse split, the tiers are for
 * when copy only applies to one of them (a price change to gold, say).
 */
export const messageAudienceSchema = z.enum([
  'members',
  'nonMembers',
  'free',
  'founder',
  'bronze',
  'silver',
  'gold',
]);
export type MessageAudience = z.infer<typeof messageAudienceSchema>;

/**
 * WHAT kind of message. Drives the icon, the tone, and the DEFAULT for
 * `dismissible` — each kind has to earn its place by changing behaviour, or the
 * list grows a new entry every time someone wants different wording.
 */
export const messageKindSchema = z.enum(['pricing', 'maintenance', 'info']);
export type MessageKind = z.infer<typeof messageKindSchema>;

const LINK_HOSTS = ['civitai.com', 'civitai.red'];

/**
 * Where a mod-authored link may point: this site (root-relative) or an https page on
 * civitai.com / civitai.red (subdomains included). The root-relative rule is `safeInternalPath`'s,
 * so `//host`, `/\host` and `/.//host` stay refused.
 */
export function isAllowedMessageLinkUrl(url: string): boolean {
  if (url.startsWith('/')) return safeInternalPath(url, '') !== '';
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      LINK_HOSTS.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`))
    );
  } catch {
    return false;
  }
}

export const messageLinkSchema = z.object({
  url: z
    .string()
    .trim()
    .max(500)
    .refine(
      isAllowedMessageLinkUrl,
      'Use a /path on this site or an https civitai.com / civitai.red URL'
    ),
  label: z.string().trim().max(40).optional(),
});
export type MessageLink = z.infer<typeof messageLinkSchema>;

export const DEFAULT_MESSAGE_LINK_LABEL = 'Learn more';

export const generatorMessageSchema = z.object({
  id: z.string(),
  /** Mod-facing name, e.g. "MiniMax H3 price change". */
  name: z.string().default(''),
  kind: messageKindSchema,
  /** The copy itself. A message without one has nothing to say and is dropped. */
  message: z.string(),
  dismissible: z.boolean(),
  /** Optional "learn more" anchor after the copy. Absent on messages saved before it existed. */
  link: messageLinkSchema.optional(),
  /** Empty = every user. */
  audiences: z.array(messageAudienceSchema).default([]),
  // Empty across all four targets = every generation, not "no generations".
  baseModels: z.array(z.string()).default([]),
  /** The older target, read only when `baseModels` is empty (`targetBaseModels`). */
  ecosystems: z.array(z.string()).default([]),
  workflows: z.array(z.string()).default([]),
  modelVersionIds: z.array(z.number().int().positive()).default([]),
  /** Epoch ms, set on first save; the only ordering messages have. */
  createdAt: z.number().int().optional(),
});
export type GeneratorMessage = z.infer<typeof generatorMessageSchema>;

export type MessageUserCtx = { isMember: boolean; tier: string };

export type MessageSelection = {
  baseModel?: string;
  workflow?: string;
  versionIds?: number[];
};

/** Whether a message's audience includes this user. */
export function messageAppliesToUser(message: GeneratorMessage, user: MessageUserCtx): boolean {
  if (!message.audiences.length) return true;
  return message.audiences.some((audience) =>
    audience === 'members'
      ? user.isMember
      : audience === 'nonMembers'
      ? !user.isMember
      : audience === user.tier
  );
}

/**
 * SERVER: narrow stored messages to the ones this user should receive. The
 * audience filter runs here rather than on the client so mod-authored copy for
 * one tier never ships in another tier's payload.
 */
export function applicableMessagesFor(
  messages: GeneratorMessage[],
  user: MessageUserCtx
): GeneratorMessage[] {
  return messages.filter(
    (message) => !!message.message.trim() && messageAppliesToUser(message, user)
  );
}

/** Whether a message's targets match the current selection. */
export function messageMatchesSelection(
  message: GeneratorMessage,
  selection: MessageSelection
): boolean {
  const { workflows, modelVersionIds } = message;
  if (
    !message.baseModels.length &&
    !message.ecosystems.length &&
    !workflows.length &&
    !modelVersionIds.length
  )
    return true;
  const baseModels = targetBaseModels(message);
  if (selection.baseModel && baseModels.includes(selection.baseModel)) return true;
  if (selection.workflow && workflows.includes(selection.workflow)) return true;
  return (selection.versionIds ?? []).some((id) => modelVersionIds.includes(id));
}

/** Matches, in the order given — deliberately not severity-sorted. */
export function messagesForSelection(
  messages: GeneratorMessage[],
  selection: MessageSelection
): GeneratorMessage[] {
  return messages.filter((message) => messageMatchesSelection(message, selection));
}

/**
 * djb2 → base36. Only ever compared against itself, so a collision costs one
 * missed re-notify rather than correctness.
 */
function fingerprint(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) hash = ((hash << 5) + hash + value.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}

/**
 * Dismissal key, fingerprinted on the copy so an edited message re-notifies
 * everyone who dismissed the old wording.
 */
export function messageDismissId(message: GeneratorMessage): string {
  return `${message.id}#${fingerprint(message.message)}`;
}

import * as z from 'zod';
import { notificationCategories, type NotificationCategory } from './constants';
import { cursorDate, notificationListCursor } from './cursor';

// The notification producer contract — the single source of truth the notifications app validates
// POST bodies against and that every caller types against. Moved here (from the monolith's
// notification.schema.ts / notification.service.ts) so producer and consumer can never disagree on
// the wire shape.

const notificationCategory = z.enum(notificationCategories);

/**
 * Identifies the underlying *event* a notification was derived from, shared by every type that can fire
 * for it (a comment that is simultaneously an @mention, a thread reply, and a comment on your model
 * carries one `dedupeKey` across all three). A partial UNIQUE ("userId", "dedupeKey") on
 * `UserNotification` collapses those to the first one that lands; `key` stays per-type so the queue and
 * `Notification` rows are unaffected. Null opts a type out of cross-type dedup entirely.
 */
const dedupeKey = z.string().nullish();

export const notificationSingleRow = z.object({
  key: z.string(),
  userId: z.number(),
  type: z.string(),
  details: z.record(z.string(), z.any()),
  dedupeKey,
});
export type NotificationSingleRow = z.infer<typeof notificationSingleRow>;

export const notificationSingleRowFull = notificationSingleRow.extend({
  category: notificationCategory,
});
export type NotificationSingleRowFull = z.infer<typeof notificationSingleRowFull>;

/**
 * The producer payload. `userId` / `userIds` are merged into a single recipient set server-side;
 * `debounceSeconds` opts the row into the debounce path (a settle window before fan-out). This is the
 * exact shape the monolith's `createNotification` accepted, lifted into the shared seam.
 */
export const createNotificationPendingRow = notificationSingleRowFull
  .omit({ userId: true })
  .extend({
    userId: z.number().optional(),
    userIds: z.array(z.number()).optional(),
    debounceSeconds: z.number().optional(),
  })
  // The debounce fan-out path writes UserNotification with a TARGETED ON CONFLICT that cannot absorb a
  // violation of the dedupe index, so it never writes "dedupeKey" — a row asking for both would have its
  // dedupeKey silently dropped. Reject it here instead of failing quietly at fan-out.
  .refine((row) => !(row.dedupeKey && row.debounceSeconds !== undefined), {
    message: 'dedupeKey is not supported on debounced notifications',
    path: ['dedupeKey'],
  });
export type CreateNotificationPendingRow = z.infer<typeof createNotificationPendingRow>;

// --- Read / count / mark / exists / bulk / cleanup contracts (the app's authed API) ------------------
// `userId` is supplied by the TRUSTED caller: the monolith authenticates the user via tRPC, then calls
// the app (over the internal, shared-secret ingress) with the resolved id. The app does not re-auth the
// end user — it trusts the caller, exactly like any internal service-to-service read.

/** One notification as returned by the read API — the base row BEFORE the monolith enriches `details`. */
export const notificationRow = z.object({
  id: z.number(),
  type: z.string(),
  category: notificationCategory,
  details: z.record(z.string(), z.any()),
  createdAt: z.coerce.date(),
  /** `createdAt` at full (microsecond) precision, for the list cursor. */
  cursorAt: z.string(),
  read: z.boolean(),
});
export type NotificationRow = z.infer<typeof notificationRow>;

export const notificationCategoryCount = z.object({
  category: notificationCategory,
  count: z.coerce.number(),
  // The count is a lower bound: the recount stopped at its row limit before reaching every matching row.
  floor: z.boolean().optional(),
});
export type NotificationCategoryCount = z.infer<typeof notificationCategoryCount>;

export const queryNotificationsInput = z.object({
  userId: z.number(),
  limit: z.number().optional(),
  // A bare date is the cursor of callers built before the keyset cursor; drop it once none is deployed.
  cursor: z.union([notificationListCursor, cursorDate]).optional(),
  category: notificationCategory.nullish(),
  unread: z.boolean().optional(),
});
export type QueryNotificationsInput = z.infer<typeof queryNotificationsInput>;

export const countNotificationsInput = z.object({
  userId: z.number(),
  unread: z.boolean().default(false),
  category: notificationCategory.nullish(),
});
export type CountNotificationsInput = z.infer<typeof countNotificationsInput>;

export const markReadInput = z.object({
  userId: z.number(),
  id: z.coerce.number().optional(),
  all: z.boolean().optional(),
  category: notificationCategory.nullish(),
});
export type MarkReadInput = z.infer<typeof markReadInput>;

export const markReadByKeysInput = z.object({
  userId: z.number(),
  keys: z.array(z.string()).min(1).max(10),
});
export type MarkReadByKeysInput = z.infer<typeof markReadByKeysInput>;

export const notificationExistsInput = z.object({ key: z.string() });
export type NotificationExistsInput = z.infer<typeof notificationExistsInput>;

/** A pre-resolved pending row (recipients already computed, no settings filter) — the bulk producer path
 * used by the notification-generator job. Distinct from `createNotificationPendingRow`, which resolves
 * userId(s) + applies the opt-out filter. */
export const createNotificationRow = z.object({
  key: z.string(),
  type: z.string(),
  category: notificationCategory,
  users: z.array(z.number()),
  details: z.record(z.string(), z.any()),
  // The worker drops any recipient with a settings row for the type at each debounced send, so an
  // opt-in type (a row means subscribed) must not be debounced.
  debounceSeconds: z.number().optional(),
  dedupeKey,
});
export type CreateNotificationRow = z.infer<typeof createNotificationRow>;
export const createNotificationsBulkInput = z.array(createNotificationRow);
export type CreateNotificationsBulkInput = z.infer<typeof createNotificationsBulkInput>;

export const cleanupNotificationsInput = z.object({
  /** Delete UserNotification rows created before this instant. */
  before: z.coerce.date(),
});
export type CleanupNotificationsInput = z.infer<typeof cleanupNotificationsInput>;

/** Users per unseen-notification read; the digest job pages through its candidates in batches. */
export const MAX_UNSEEN_USERS = 1000;
/** Newest unseen notifications returned per user. */
export const MAX_UNSEEN_ITEMS = 20;
/** Per-user count ceiling: past it the count is reported as a floor, so one busy user can't stall a read. */
export const UNSEEN_COUNT_LIMIT = 1000;

export const unseenNotificationsInput = z.object({
  /** Each user with the instant after which a notification counts: their window start. */
  users: z
    .array(z.object({ userId: z.number().int().positive(), since: z.coerce.date() }))
    .min(1)
    .max(MAX_UNSEEN_USERS),
  /** Types left out of the count and the list (the ones already sent by email when they happened). */
  excludeTypes: z.array(z.string()).max(1000).default([]),
  limit: z.number().int().min(1).max(MAX_UNSEEN_ITEMS),
});
export type UnseenNotificationsInput = z.input<typeof unseenNotificationsInput>;

export type UnseenNotificationItem = {
  id: number;
  type: string;
  category: NotificationCategory;
  details: Record<string, unknown>;
  createdAt: Date;
};

/** A user with at least one unseen notification in their window; users with none are left out. */
export type UnseenNotifications = {
  userId: number;
  /** Unseen notifications in the window, at most UNSEEN_COUNT_LIMIT. */
  total: number;
  /** True when the count stopped at UNSEEN_COUNT_LIMIT. */
  floor: boolean;
  /** The newest `limit`, newest first. */
  items: UnseenNotificationItem[];
};

// --- System notices (POST /notifications/notices) --------------------------------------------------

export const systemNoticeTypes = [
  'system-message',
  'system-announcement',
  'event-reminder',
] as const;
export type SystemNoticeType = (typeof systemNoticeTypes)[number];
export const MAX_NOTICE_RECIPIENTS = 50_000;
export const MAX_NOTICE_PARAM_LENGTH = 100;
export const MAX_NOTICE_MESSAGE_LENGTH = 500;
export const MAX_NOTICE_TITLE_LENGTH = 60;

const placeholderPattern = /\{([A-Za-z0-9_]+)\}/g;

export function noticePlaceholders(message: string): string[] {
  return [...new Set([...message.matchAll(placeholderPattern)].map((m) => m[1]))];
}

export function renderNoticeMessage(message: string, params: Record<string, string> = {}): string {
  return message.replace(placeholderPattern, (_, name: string) => params[name] ?? `{${name}}`);
}

const noticeUserId = z.number().int().positive();
const SITE_ORIGIN = 'https://civitai.com';
// Browsers read "\" as "/" and drop tabs and newlines, so "/\evil.com" or "/\t/evil.com" leaves the
// site; resolving against a fixed origin is the check that matches what the browser will do.
function isSitePath(url: string): boolean {
  if (!url.startsWith('/') || /[\\\s]/.test(url)) return false;
  try {
    return new URL(url, SITE_ORIGIN).origin === SITE_ORIGIN;
  } catch {
    return false;
  }
}
const hasHtml = (s: string) => /[<>]/.test(s);

const noticeSendId = z.string().regex(/^[a-z0-9-]{3,80}$/, 'sendId must match [a-z0-9-]{3,80}');
export const MAX_NOTICE_EXCLUDE_SEND_IDS = 5;

export const sendSystemNoticesInput = z
  .object({
    sendId: noticeSendId,
    /**
     * Earlier sendIds whose recipients count as alreadySent here. A sendId pins its type, message,
     * url and title, so changing any of them means a new sendId; this keeps that new send from reaching
     * the users the old one already did.
     */
    excludeSendIds: z.array(noticeSendId).max(MAX_NOTICE_EXCLUDE_SEND_IDS).optional(),
    mode: z.enum(['dry-run', 'send']).default('dry-run'),
    type: z.enum(systemNoticeTypes),
    message: z
      .string()
      .min(1)
      .max(MAX_NOTICE_MESSAGE_LENGTH)
      .refine((s) => !hasHtml(s), 'message may not contain HTML'),
    url: z.string().max(1000).refine(isSitePath, 'url must be a path on this site').optional(),
    /** Push notification title; without one the push is titled with the type's display name. */
    title: z
      .string()
      .min(1)
      .max(MAX_NOTICE_TITLE_LENGTH)
      .refine((s) => !hasHtml(s), 'title may not contain HTML')
      .optional(),
    userIds: z.array(noticeUserId).optional(),
    recipients: z
      .array(
        z.object({
          userId: noticeUserId,
          params: z.record(z.string(), z.string().max(MAX_NOTICE_PARAM_LENGTH)),
        })
      )
      .optional(),
    includeInactive: z.boolean().default(false),
    sentBy: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(200),
  })
  .superRefine((input, ctx) => {
    if (!!input.userIds === !!input.recipients) {
      ctx.addIssue({ code: 'custom', message: 'Pass exactly one of userIds or recipients' });
      return;
    }
    const ids = input.userIds ?? input.recipients!.map((r) => r.userId);
    if (ids.length < 1 || ids.length > MAX_NOTICE_RECIPIENTS) {
      ctx.addIssue({
        code: 'custom',
        message: `Between 1 and ${MAX_NOTICE_RECIPIENTS} recipients per call (got ${ids.length})`,
      });
      return;
    }
    const seen = new Set<number>();
    const duplicates = new Set<number>();
    for (const id of ids) (seen.has(id) ? duplicates : seen).add(id);
    if (duplicates.size) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate userIds: ${[...duplicates].slice(0, 100).join(', ')}`,
      });
    }

    const placeholders = noticePlaceholders(input.message);
    if (input.userIds) {
      if (placeholders.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['message'],
          message: `message has placeholders (${placeholders.join(
            ', '
          )}); use recipients with params`,
        });
      }
      return;
    }
    const expected = new Set(placeholders);
    const bad: number[] = [];
    for (const { userId, params } of input.recipients!) {
      const keys = Object.keys(params);
      const rendered = renderNoticeMessage(input.message, params);
      if (
        keys.length !== expected.size ||
        keys.some((k) => !expected.has(k)) ||
        rendered.length > MAX_NOTICE_MESSAGE_LENGTH ||
        Object.values(params).some(hasHtml)
      ) {
        bad.push(userId);
      }
    }
    if (bad.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['recipients'],
        message: `params must supply exactly {${placeholders.join(
          ', '
        )}}, with no HTML and a rendered message of at most ${MAX_NOTICE_MESSAGE_LENGTH} characters; failing userIds: ${bad
          .slice(0, 100)
          .join(', ')}${bad.length > 100 ? ` (+${bad.length - 100} more)` : ''}`,
      });
    }
  });
export type SendSystemNoticesInput = z.input<typeof sendSystemNoticesInput>;
export type SendSystemNoticesParsed = z.output<typeof sendSystemNoticesInput>;

export const noticeBuckets = [
  'queued',
  'optedOut',
  'unknownUser',
  'inactiveUser',
  'alreadySent',
] as const;
export type NoticeBucket = (typeof noticeBuckets)[number];

export type SendSystemNoticesResult = {
  sendId: string;
  mode: 'dry-run' | 'send';
  requested: number;
  counts: Record<NoticeBucket, number>;
  samples: Array<{ userId: number; message: string; url?: string }>;
  /** Dropped userIds per bucket, capped at 1,000 each. */
  dropped: Partial<Record<Exclude<NoticeBucket, 'queued'>, number[]>>;
};

export const getSystemNoticeSendInput = z.object({ sendId: z.string() });
export type GetSystemNoticeSendInput = z.infer<typeof getSystemNoticeSendInput>;

export type SystemNoticeSendRecord = {
  sendId: string;
  type: SystemNoticeType;
  message: string;
  url: string | null;
  contentHash: string;
  sentBy: string;
  actorUserId: number | null;
  reason: string;
  credential: string;
  requested: number;
  queued: number;
  optedOut: number;
  unknownUser: number;
  inactiveUser: number;
  alreadySent: number;
  dryRuns: number;
  sends: number;
  firstAt: string;
  lastAt: string;
};

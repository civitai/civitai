// Notification category + signal-type constants. Single source of truth shared by every producer
// (the monolith, the orchestrator gateway, future apps) and the notifications app itself, so the
// enum can't drift between the create path, the fan-out worker, and the DB `NotificationCategory`
// type.

export const notificationCategories = [
  'Comment',
  'Update',
  'Milestone',
  'Bounty',
  'Buzz',
  'Creator',
  'Referral',
  'Service',
  'System',
  'Moderation',
  'Other',
] as const;

export type NotificationCategory = (typeof notificationCategories)[number];

/** Enum-style accessor mirroring the monolith's `NotificationCategory` enum (value === key). */
export const NotificationCategory = Object.fromEntries(
  notificationCategories.map((c) => [c, c])
) as { [K in NotificationCategory]: K };

/**
 * Realtime signal type POSTed to the signals service per affected user after fan-out
 * (`${SIGNALS_ENDPOINT}/users/{userId}/signals/{newNotificationSignal}`). The client subscribes to
 * this to bump its unread badge without a poll.
 */
export const newNotificationSignal = 'notification:new';

/**
 * Types that send email: the processors with `defaultEmail` (a main-app test pins the two). The
 * fan-out worker has no registry, so it gates on this list.
 */
export const emailNotificationTypes: readonly string[] = [
  'service-deal-requested',
  'service-deal-accepted',
  'service-deal-declined',
  'service-deal-expired',
  'service-deal-delivered',
  'service-deal-revision-requested',
  'service-deal-cancellation-requested',
  'service-deal-completed',
  'service-deal-paid-out',
  'service-deal-disputed',
  'service-deal-dispute-resolved',
  'service-deal-cancellation-accepted',
  'service-deal-cancellation-declined',
  'service-deal-cancelled',
  'service-deal-auto-complete-soon',
  'service-deal-due-soon',
  'service-deal-overdue',
  'service-deal-review-due',
  'app-block-approved',
  'app-block-rejected',
  'app-listing-rejected',
  'app-listing-reset-to-pending',
  'app-access-request-approved',
  'app-access-request-declined',
  // The app owner's copy of a staff on-behalf submit's review outcome.
  'app-platform-update-approved',
  'app-platform-update-rejected',
  'app-review-reply-to-moderator',
  'app-review-reply-to-developer',
];

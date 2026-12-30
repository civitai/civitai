import { escape as escapeHtml } from 'he';
import { createEmail, type EmailRenderContext } from '~/server/email/templates/base.email';
import { absoluteUrl, notificationSettingsUrl } from '~/server/email/templates/notification.email';
import {
  EMAIL_DIVIDER_CLASS,
  EMAIL_MUTED_CLASS,
  emailFontStack,
  emailTheme,
  simpleEmailWithTemplate,
} from '~/server/email/templates/util';
import { MISSED_DIGEST_EMAIL_TYPE } from '~/server/notifications/missed-digest.constants';
import { getBaseUrl } from '~/server/utils/url-helpers';

/** Where the digest's rewritten (non-item) links start counting: above any item position. */
export const DIGEST_REWRITTEN_LINKS_FROM = 101;

export type MissedNotificationsDigestItem = { message: string; url?: string };

export type MissedNotificationsDigestData = {
  to: string;
  /** The newest unseen notifications, newest first, already capped. */
  items: MissedNotificationsDigestItem[];
  /** New homepage announcements: listed last, under their own heading, and never counted. */
  announcements?: MissedNotificationsDigestItem[];
  /** Unseen notifications in the window, including the listed ones. */
  total: number;
  /** True when `total` stopped at its ceiling, so the real number may be higher. */
  totalIsFloor: boolean;
  /** The recipient's signed unsubscribe link; each send adds its send id (base.email.ts). */
  unsubscribeUrl: string;
  /** The "See all notifications" link; the notifications page when not given. */
  allUrl?: string;
};

/** The longest an item's line may be in the digest, counting the trailing ellipsis. */
const DIGEST_ITEM_MAX_CHARS = 140;
/** How far back from the cap a space may be and still be cut at, so a word is not split. */
const DIGEST_ITEM_WORD_WINDOW = 20;

/**
 * An item's message as the digest shows it, in both parts: whitespace and line breaks collapsed to
 * single spaces, and anything past DIGEST_ITEM_MAX_CHARS cut (on a space within the last
 * DIGEST_ITEM_WORD_WINDOW characters when there is one) and ended with "…". Returns plain text;
 * the HTML part escapes the result, so an entity is never cut in half. Counts code points, so an
 * emoji is never split into a lone surrogate.
 */
const digestItemText = (message: string) => {
  const chars = Array.from(message.replace(/\s+/g, ' ').trim());
  if (chars.length <= DIGEST_ITEM_MAX_CHARS) return chars.join('');
  const head = chars.slice(0, DIGEST_ITEM_MAX_CHARS - 1);
  const space = head.lastIndexOf(' ');
  const cut = space >= head.length - DIGEST_ITEM_WORD_WINDOW ? head.slice(0, space) : head;
  return `${cut.join('').trimEnd()}…`;
};

export const notificationsPageUrl = () => `${getBaseUrl()}/user/notifications`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const countLabel = ({ total, totalIsFloor }: MissedNotificationsDigestData) =>
  totalIsFloor ? `${total}+ notifications` : plural(total, 'notification');

const subjectFor = (data: MissedNotificationsDigestData) =>
  `You have ${countLabel(data)} you haven't seen`;

/** "and N more", or nothing when every unseen notification is listed. */
const moreLine = (data: MissedNotificationsDigestData) => {
  const more = data.total - data.items.length;
  if (more <= 0 && !data.totalIsFloor) return undefined;
  return data.totalIsFloor ? `and ${Math.max(more, 0)}+ more` : `and ${more} more`;
};

const SETTINGS_LABEL = 'Adjust your notifications';
const WHY_LINE = "You're getting this because you have notifications you haven't seen.";
const announcementHeading = (count: number) =>
  count === 1 ? 'Site announcement' : 'Site announcements';

export const missedNotificationsDigestEmail = createEmail({
  template: 'missedNotificationsDigest',
  mailClass: 'lifecycle',
  // createEmail sets List-Unsubscribe and List-Unsubscribe-Post from this link.
  optOut: {
    type: MISSED_DIGEST_EMAIL_TYPE,
    url: (data: MissedNotificationsDigestData) => data.unsubscribeUrl,
  },
  // Positions 0 to 100 are the digest's own (its button and items, through digest-click); the
  // settings and footer links the rewriter tracks count from 101.
  trackedLinksFrom: DIGEST_REWRITTEN_LINKS_FROM,
  header: (data: MissedNotificationsDigestData) => ({
    subject: subjectFor(data),
    to: data.to,
  }),
  html: (data: MissedNotificationsDigestData, ctx?: EmailRenderContext) => {
    const unsubscribeUrl = ctx?.unsubscribeUrl ?? data.unsubscribeUrl;
    // A table row per item, not <li> margins: Gmail and Outlook drop or collapse those, so the
    // items ran together. Padding on a cell and a top border between rows survive both. Classic
    // Outlook does not carry the body cell's font into a nested table, so the cell sets its own;
    // em-text gives it the body's dark-mode colour, and the divider class the dark border.
    const font = emailFontStack.replace(/"/g, "'");
    const announcements = data.announcements ?? [];
    const rows = [...data.items, ...announcements]
      .map(({ message, url }, i) => {
        const link = absoluteUrl(url);
        const text = escapeHtml(digestItemText(message));
        const heading =
          announcements.length && i === data.items.length
            ? `<span class="${EMAIL_MUTED_CLASS}" style="display: block; font-size: 12px; line-height: 16px; font-weight: bold; color: ${
                emailTheme.muted
              };">${announcementHeading(announcements.length)}</span>`
            : '';
        const divider = i === 0 ? '' : ` border-top: 1px solid ${emailTheme.border};`;
        const classes = i === 0 ? 'em-text' : `em-text ${EMAIL_DIVIDER_CLASS}`;
        return `<tr><td class="${classes}" style="padding: 12px 0;${divider} text-align: left; font-family: ${font}; font-size: 16px; line-height: 24px; color: ${
          emailTheme.text
        }; word-break: break-word;">${heading}${
          link
            ? `<a href="${escapeHtml(link)}" style="color: ${emailTheme.link};">${text}</a>`
            : text
        }</td></tr>`;
      })
      .join('');
    const more = moreLine(data);
    const linkStyle = `color: ${emailTheme.link};`;
    const footer = `${escapeHtml(
      WHY_LINE
    )} Turn this weekly email off, or any type of notification, in your <a href="${notificationSettingsUrl()}" style="${linkStyle}">notification settings</a>. Or <a href="${escapeHtml(
      unsubscribeUrl
    )}" style="${linkStyle}">unsubscribe with one click</a>.`;
    const settingsButton = `<table role="presentation" border="0" cellspacing="0" cellpadding="0" style="margin: 0 auto;"><tr><td align="center" style="border: 1px solid ${
      emailTheme.link
    }; border-radius: 8px; mso-padding-alt: 12px 24px;"><a href="${notificationSettingsUrl()}" target="_blank" style="display: inline-block; padding: 12px 24px; min-width: 160px; font-family: ${font}; font-size: 16px; line-height: 24px; font-weight: bold; color: ${
      emailTheme.link
    }; text-align: center; text-decoration: none;">${SETTINGS_LABEL}</a></td></tr></table>`;
    return simpleEmailWithTemplate({
      icon: '📬',
      accent: 'blue',
      eyebrow: 'Weekly digest',
      header: escapeHtml(`Notifications you missed this week`),
      body: `<p style="margin: 0;">${escapeHtml(
        `You have ${countLabel(data)} on Civitai you haven't seen.`
      )}</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 16px 0; border-collapse: collapse;">${rows}</table>${
        more ? `<p>${escapeHtml(more)}</p>` : ''
      }`,
      btnUrl: escapeHtml(data.allUrl ?? notificationsPageUrl()),
      btnLabel: 'See all notifications',
      afterButton: settingsButton,
      footer,
    });
  },
  text: (data: MissedNotificationsDigestData, ctx?: EmailRenderContext) => {
    const more = moreLine(data);
    const announcements = data.announcements ?? [];
    const lines = (items: MissedNotificationsDigestItem[]) =>
      items
        .map(({ message, url }) => {
          const link = absoluteUrl(url);
          const text = digestItemText(message);
          return link ? `- ${text}\n  ${link}` : `- ${text}`;
        })
        .join('\n\n');
    return [
      `You have ${countLabel(data)} on Civitai you haven't seen.`,
      lines(data.items),
      announcements.length
        ? `${announcementHeading(announcements.length)}:\n\n${lines(announcements)}`
        : '',
      more ?? '',
      `See all notifications: ${data.allUrl ?? notificationsPageUrl()}`,
      `${SETTINGS_LABEL}: ${notificationSettingsUrl()}`,
      `${WHY_LINE} Turn this weekly email off, or any type of notification, in your notification settings.`,
      `Or unsubscribe with one click: ${ctx?.unsubscribeUrl ?? data.unsubscribeUrl}`,
    ]
      .filter(Boolean)
      .join('\n\n');
  },
  testData: async (input?: { to?: string }) => ({
    to: input?.to ?? 'test@test.com',
    items: [
      { message: 'Someone replied to your comment.', url: '/models/1' },
      { message: 'Your image got 10 reactions.', url: '/images/1' },
    ],
    announcements: [{ message: 'A new contest starts on Saturday', url: '/events' }],
    total: 14,
    totalIsFloor: false,
    unsubscribeUrl: `${getBaseUrl()}/api/notifications/email-unsubscribe?u=1&t=missed-notification-digest&s=x`,
  }),
});

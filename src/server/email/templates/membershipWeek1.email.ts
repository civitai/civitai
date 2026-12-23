import { escape as escapeHtml } from 'he';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { createEmail, type EmailRenderContext } from '~/server/email/templates/base.email';
import { notificationSettingsUrl } from '~/server/email/templates/notification.email';
import { emailTheme, simpleEmailWithTemplate } from '~/server/email/templates/util';
import { getBaseUrl } from '~/server/utils/url-helpers';

/** The email opt-out is the notice type's own, so its settings row has one email switch. */
export const MEMBERSHIP_TIP_EMAIL_TYPE = 'membership-tip';

export type MembershipWeek1EmailData = {
  to: string;
  /** The recipient's signed unsubscribe link; each send adds its send id (base.email.ts). */
  unsubscribeUrl: string;
} & (
  | {
      kind: 'new';
      /** The member's hearted-images page; null when they have no hearts or no username. */
      heartsPath: string | null;
      /** Up to three of them, public level only. */
      images: { id: number; url: string }[];
    }
  | { kind: 'idle' }
);

const contentFor = (data: MembershipWeek1EmailData) => {
  const generator = { btnUrl: `${getBaseUrl()}/generate`, btnLabel: 'Open the generator' };
  if (data.kind === 'idle')
    return {
      subject: 'Pick up where you left off',
      line: 'The generator is ready when you are.',
      images: [],
      ...generator,
    };
  const line = 'Pick an image and remix it. Generating costs Buzz.';
  if (!data.heartsPath) return { subject: 'Make something today', line, images: [], ...generator };
  return {
    subject: "Make something from what you've hearted",
    line,
    images: data.images,
    btnUrl: `${getBaseUrl()}${data.heartsPath}`,
    btnLabel: 'See your hearts',
  };
};

export const membershipWeek1Email = createEmail({
  template: 'membershipWeek1',
  mailClass: 'lifecycle',
  optOut: {
    type: MEMBERSHIP_TIP_EMAIL_TYPE,
    url: (data: MembershipWeek1EmailData) => data.unsubscribeUrl,
  },
  header: (data: MembershipWeek1EmailData) => ({ subject: contentFor(data).subject, to: data.to }),
  html: (data: MembershipWeek1EmailData, ctx?: EmailRenderContext) => {
    const { subject, line, images, btnUrl, btnLabel } = contentFor(data);
    const cells = images
      .map(
        ({ id, url }) =>
          `<td width="33%" style="padding: 4px;"><a href="${getBaseUrl()}/images/${id}"><img src="${escapeHtml(
            getEdgeUrl(url, { width: 320, type: 'image' })
          )}" alt="An image you hearted" width="150" style="display: block; width: 100%; height: auto; border: 0; border-radius: 8px;"></a></td>`
      )
      .join('');
    const linkStyle = `color: ${emailTheme.link};`;
    return simpleEmailWithTemplate({
      icon: '🎨',
      accent: 'blue',
      eyebrow: 'Membership',
      header: escapeHtml(subject),
      body: `<p style="margin: 0;">${escapeHtml(line)}</p>${
        cells
          ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 16px 0;"><tr>${cells}</tr></table>`
          : ''
      }`,
      btnUrl: escapeHtml(btnUrl),
      btnLabel,
      footer: `You can turn membership tips off anytime in your <a href="${notificationSettingsUrl()}" style="${linkStyle}">notification settings</a>. Or <a href="${escapeHtml(
        ctx?.unsubscribeUrl ?? data.unsubscribeUrl
      )}" style="${linkStyle}">unsubscribe from these emails</a>.`,
    });
  },
  testData: async (): Promise<MembershipWeek1EmailData> => ({
    to: 'test@test.com',
    kind: 'new',
    heartsPath: '/user/test/images?section=reactions&reactions=Heart',
    images: [],
    unsubscribeUrl: `${getBaseUrl()}/api/notifications/email-unsubscribe?u=1&t=membership-tip&s=x`,
  }),
});

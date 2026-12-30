import { sendEmailStrict } from '@civitai/email';
import { escapeHtml } from '@civitai/shared/html-escape';
import { env } from '$env/dynamic/private';

/** The moderation alert inbox, shared by intake and the tick. */
export async function caseAlert(
  subject: string,
  text: string,
  template: string,
  { cc }: { cc?: string } = {}
) {
  const to = env.MODERATION_ALERT_EMAIL;
  if (!to)
    throw Object.assign(new Error('MODERATION_ALERT_EMAIL is not set'), { name: 'NoAlertAddress' });
  await sendEmailStrict({
    to,
    cc: cc || null,
    subject,
    text,
    html: `<pre>${escapeHtml(text)}</pre>`,
    tags: { template, mailClass: 'transactional' },
  });
}

export const caseLabel = (c: { minor: boolean; publicRef: string; processKey: string }) =>
  `${c.minor ? '[MINOR, escalate to Legal] ' : ''}${c.publicRef} (${c.processKey})`;

/** A new filing's alert, first attempt or retry: Legal is copied when the caller says so. */
export const filingAlert = (subject: string, text: string, { copyLegal }: { copyLegal: boolean }) =>
  caseAlert(subject, text, 'caseIntakeAlert', {
    cc: copyLegal ? env.CASE_MINOR_ALERT_CC : undefined,
  });

/** What a party sent to a case: Legal is copied for the forms the caller names. */
export const infoAlert = (subject: string, text: string, { copyLegal }: { copyLegal: boolean }) =>
  caseAlert(subject, text, 'caseInfoAlert', {
    cc: copyLegal ? env.CASE_MINOR_ALERT_CC : undefined,
  });

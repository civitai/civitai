import { describe, expect, it } from 'vitest';
import { setEnv } from '~/__tests__/mocks/env.mock';
import {
  missedNotificationsDigestEmail,
  type MissedNotificationsDigestItem,
} from '~/server/email/templates/missedNotificationsDigest.email';

setEnv({ NEXTAUTH_URL: 'https://civitai.com' });

const data = (items: MissedNotificationsDigestItem[]) => ({
  to: 'test@test.com',
  items,
  total: items.length,
  totalIsFloor: false,
  unsubscribeUrl: 'https://civitai.com/api/notifications/email-unsubscribe?u=1&s=x',
});
const html = (items: MissedNotificationsDigestItem[]) =>
  missedNotificationsDigestEmail.getHtml(data(items));
const text = (items: MissedNotificationsDigestItem[]) =>
  missedNotificationsDigestEmail.getText(data(items));

/** The text inside each item's cell (or link), in order. */
const itemTexts = (out: string) =>
  [
    ...out.matchAll(
      /<tr><td class="em-text(?: em-divider)?" style="padding: 12px 0;[^"]*">(?:<a [^>]*>)?(.*?)(?:<\/a>)?<\/td><\/tr>/g
    ),
  ].map((m) =>
    // The shell writes non-ASCII as numeric entities (the ellipsis); read them back as characters.
    m[1]!.replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
  );

// 50 six-character words: 300 characters, and the 139-character head ends one letter into w0024.
const LONG =
  Array.from({ length: 50 }, (_, i) => `w${String(i + 1).padStart(4, '0')}`).join(' ') + ' ';

describe('missed notifications digest: item truncation', () => {
  it('cuts a 300-character message at the last word boundary and ends it with an ellipsis', () => {
    expect(LONG).toHaveLength(300);
    const expected =
      'w0001 w0002 w0003 w0004 w0005 w0006 w0007 w0008 w0009 w0010 w0011 w0012 w0013 w0014 ' +
      'w0015 w0016 w0017 w0018 w0019 w0020 w0021 w0022 w0023…';
    expect(itemTexts(html([{ message: LONG }]))).toEqual([expected]);
    expect(text([{ message: LONG }])).toContain(`- ${expected}\n`);
    expect(text([{ message: LONG }])).not.toContain('w0024');
  });

  it('cuts a message with no space near the cap at 139 characters plus the ellipsis', () => {
    const out = itemTexts(html([{ message: 'x'.repeat(300) }]));
    expect(out).toEqual([`${'x'.repeat(139)}…`]);
  });

  // Invariant guard: base renders short messages unchanged too.
  it('leaves a short message unchanged', () => {
    expect(itemTexts(html([{ message: 'Someone replied to your comment.' }]))).toEqual([
      'Someone replied to your comment.',
    ]);
  });

  it('collapses line breaks and runs of whitespace to single spaces', () => {
    const message = 'Alice\n\n  replied\tto   your comment.';
    expect(itemTexts(html([{ message }]))).toEqual(['Alice replied to your comment.']);
    expect(text([{ message }])).toContain('- Alice replied to your comment.\n');
  });

  it('truncates before escaping, so & and < near the cut are whole entities', () => {
    const message = `${'a'.repeat(130)} & <b> tail that runs well past the cap`;
    expect(itemTexts(html([{ message }]))).toEqual([`${'a'.repeat(130)} &amp; &lt;b&gt;…`]);
    expect(text([{ message }])).toContain(`- ${'a'.repeat(130)} & <b>…\n`);
  });
});

describe('missed notifications digest: separation between items', () => {
  const items = [
    { message: 'First item', url: '/models/1' },
    { message: 'Second item', url: '/models/2' },
    { message: 'Third item' },
  ];

  it('renders each item as a padded table row with a divider above every row but the first', () => {
    const out = html(items);
    expect(out).not.toContain('<li');
    const cell = (classes: string, divider: string) =>
      `<tr><td class="${classes}" style="padding: 12px 0;${divider} text-align: left; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji'; font-size: 16px; line-height: 24px; color: #212529; word-break: break-word;">`;
    const divided = cell('em-text em-divider', ' border-top: 1px solid #dee2e6;');
    expect(out).toContain(
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 16px 0; border-collapse: collapse;">' +
        `${cell(
          'em-text',
          ''
        )}<a href="https://civitai.com/models/1" style="color: #1971C2;">First item</a></td></tr>` +
        `${divided}<a href="https://civitai.com/models/2" style="color: #1971C2;">Second item</a></td></tr>` +
        `${divided}Third item</td></tr></table>`
    );
  });

  it('darkens the dividers in dark mode, as the shell darkens its own', () => {
    const dark = html(items).match(/@media \(prefers-color-scheme: dark\) \{([^]*?)\n  \}/)![1]!;
    expect(dark).toContain('.em-divider { border-color: #373A40 !important; }');
  });

  it('puts a blank line between items in the plain-text part', () => {
    expect(text(items)).toContain(
      '- First item\n  https://civitai.com/models/1\n\n- Second item\n  https://civitai.com/models/2\n\n- Third item'
    );
  });
});

describe('missed notifications digest: footer', () => {
  const SETTINGS = 'https://civitai.com/user/account#notification-settings';
  const UNSUBSCRIBE = 'https://civitai.com/api/notifications/email-unsubscribe?u=1&s=x';

  it('has a button to the notification settings, and says how to turn the email off', () => {
    const out = html([]);
    expect(out).toMatch(
      /<a href="https:\/\/civitai\.com\/user\/account#notification-settings"[^>]*>Adjust your notifications<\/a>/
    );
    expect(out).toContain(
      `<a href="${SETTINGS}" style="color: #1971C2;">notification settings</a>`
    );
    expect(out).toContain(
      '<a href="https://civitai.com/api/notifications/email-unsubscribe?u=1&amp;s=x" style="color: #1971C2;">unsubscribe with one click</a>'
    );
  });

  it('gives both links in the plain-text part', () => {
    expect(text([])).toContain(`Adjust your notifications: ${SETTINGS}`);
    expect(text([])).toContain(`Or unsubscribe with one click: ${UNSUBSCRIBE}`);
  });
});

describe('missed notifications digest: announcements', () => {
  const withAnnouncements = {
    ...data([{ message: 'First item', url: '/models/1' }]),
    announcements: [{ message: 'Contest <opens> Saturday', url: '/events' }],
  };

  it('puts them after the notifications under their own heading, outside the count', () => {
    const out = missedNotificationsDigestEmail.getHtml(withAnnouncements);
    expect(out).toMatch(/First item[^]*>Site announcement<[^]*Contest &lt;opens&gt; Saturday/);
    expect(out).toContain('You have 1 notification on Civitai');
    expect(out).not.toMatch(/and -?\d+ more/);
    expect(missedNotificationsDigestEmail.getText(withAnnouncements)).toContain(
      'Site announcement:\n\n- Contest <opens> Saturday\n  https://civitai.com/events'
    );
  });

  it('shows no heading without any', () => {
    expect(html([{ message: 'First item' }])).not.toContain('Site announcement');
  });
});

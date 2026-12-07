import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Some inbox services store mail as 3-byte UTF-8 and cut the message at the first 4-byte character
// (an emoji). The shell writes every non-ASCII character as a numeric entity, and the plain-text
// fallback turns those back into characters.
const sentMail = vi.hoisted(() => [] as { html?: string; text?: string }[]);
vi.mock('nodemailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('nodemailer')>();
  const createTransport = () => ({
    sendMail: async (mail: { html?: string; text?: string }) => {
      sentMail.push(mail);
      return { rejected: [] };
    },
  });
  return { ...actual, default: { ...actual.default, createTransport } };
});

const ENV = {
  EMAIL_HOST: 'smtp.example.test',
  EMAIL_PORT: '587',
  EMAIL_USER: 'user',
  EMAIL_PASS: 'pass',
  EMAIL_FROM: 'Civitai <noreply@example.test>',
};

const NON_ASCII = /[^\x00-\x7F]/;

describe('encodeNonAscii', () => {
  it('writes a code point above U+FFFF as one entity, and leaves ASCII alone', async () => {
    const { encodeNonAscii } = await import('../shell');
    expect(encodeNonAscii('\u{1F511}')).toBe('&#x1F511;');
    expect(encodeNonAscii('a<b> \u00e9 \u2014')).toBe('a<b> &#xE9; &#x2014;');
  });
});

describe('renderEmailShell', () => {
  it('has no non-ASCII character, whether in the badge, heading, body or footer', async () => {
    const { renderEmailShell } = await import('../shell');
    const html = renderEmailShell({
      icon: '\u{1F511}',
      eyebrow: 'Caf\u00e9',
      header: 'Sign in \u2713',
      body: '<p>na\u00efve \u2014 \u{1F389}</p>',
      btnUrl: 'https://example.test/x',
      btnLabel: 'Go',
      footer: 'Bye \u{1F44B}',
    });
    expect(html).not.toMatch(NON_ASCII);
    expect(html).toContain('&#x1F511;');
    expect(html).toContain('Sign in &#x2713;');
  });
});

describe('plain-text fallback', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    Object.assign(process.env, ENV);
    sentMail.length = 0;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('removeTags reads entities as the real characters', async () => {
    const { removeTags } = await import('../string');
    expect(removeTags('<p>na&#xEF;ve &#x1F389; &#8212; &#xD800;</p>')).toBe(
      'na\u00efve \u{1F389} \u2014 &#xD800;'
    );
  });

  it('removeTags leaves an out-of-range or zero code point as written, never throwing', async () => {
    const { removeTags } = await import('../string');
    expect(removeTags('<p>a &#x110000; b &#0; c &#99999999999;</p>')).toBe(
      'a &#x110000; b &#0; c &#99999999999;'
    );
  });

  it('a template with no text() gets a text part with the real characters, not entities', async () => {
    vi.resetModules(); // client.ts memoizes its transport
    const { createEmail } = await import('../create-email');
    const { renderEmailShell } = await import('../shell');
    const email = createEmail({
      template: 'inviteSent',
      mailClass: 'transactional',
      header: (to: string) => ({ subject: 'Hi', to }),
      html: () => renderEmailShell({ header: 'Hello', body: '<p>na\u00efve \u2014 \u{1F389}</p>' }),
    });
    await email.send('a@example.test');
    const [mail] = sentMail;
    expect(mail!.html).not.toMatch(NON_ASCII);
    expect(mail!.text).toContain('na\u00efve \u2014 \u{1F389}');
    expect(mail!.text).not.toMatch(/&#x?[0-9a-f]+;/i);
  });
});

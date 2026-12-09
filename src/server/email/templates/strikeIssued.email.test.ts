import { describe, expect, it } from 'vitest';
import { strikeIssuedEmail } from '~/server/email/templates/strikeIssued.email';
import { StrikeReason } from '~/shared/utils/prisma/enums';

const data = {
  to: 'user@example.com',
  username: 'TestUser',
  reason: StrikeReason.TOSViolation,
  description: 'Example description',
  points: 1,
  activePoints: 1,
  expiresAt: new Date('2027-01-01T00:00:00Z'),
};

describe('strikeIssuedEmail support link', () => {
  it('points the contact-support link at the site support page, not the support site', () => {
    const html = strikeIssuedEmail.getHtml(data);
    const text = strikeIssuedEmail.getText(data);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs).toContain('https://civitai.com/support');
    expect(text).toContain('https://civitai.com/support');
    expect(html).not.toContain('support.civitai.com');
    expect(text).not.toContain('support.civitai.com');
  });
});

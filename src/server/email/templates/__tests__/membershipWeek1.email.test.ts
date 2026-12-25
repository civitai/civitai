import { describe, expect, it } from 'vitest';
import { membershipWeek1Email } from '~/server/email/templates/membershipWeek1.email';

const base = { to: 'a@x.test', unsubscribeUrl: 'https://x.test/unsubscribe' };

describe('membershipWeek1Email', () => {
  it('tells only a member who hearted something to use their hearts', () => {
    const heartsPath = '/user/ann/images?section=reactions&reactions=Heart';
    const withHearts = membershipWeek1Email.getHtml({
      ...base,
      kind: 'new',
      heartsPath,
      images: [],
    });
    expect(withHearts).toContain('hearted');
    expect(withHearts).toContain('See your hearts');

    const without = membershipWeek1Email.getHtml({
      ...base,
      kind: 'new',
      heartsPath: null,
      images: [],
    });
    expect(without).toContain('Open the generator');
    expect(without).not.toMatch(/heart/i);
  });
});

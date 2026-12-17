import { describe, expect, it } from 'vitest';
import { notAvailablePage } from './not-available-page';

const switchUrl = 'https://quant.civitai.com/auth/switch?returnUrl=%2Fa%3Fb%3D1&x=1';

describe('notAvailablePage', () => {
  it('is a 403 with the switch link, the username and the back link', async () => {
    const res = notAvailablePage({ username: 'alice', switchUrl });
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain("Quant Studio isn't available yet");
    expect(html).toContain('Signed in as <strong>alice</strong>');
    expect(html).toContain('Switch account');
    expect(html).toContain('href="https://civitai.com/models"');
    // attribute-escaped, so the & in the URL can't break out of the href
    expect(html).toContain('&amp;x=1');
  });

  it('escapes markup in the username', async () => {
    const html = await notAvailablePage({
      username: '<script>alert("x")</script>',
      switchUrl,
    }).text();
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  });

  it('omits the signed-in line without a username', async () => {
    const html = await notAvailablePage({ switchUrl }).text();
    expect(html).not.toContain('Signed in as');
    expect(html).toContain('Switch account');
  });
});

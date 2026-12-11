import { describe, expect, it } from 'vitest';
import { spokeForbiddenResponse } from '../spoke-wrong-account';

const SELF = 'https://moderator.civitai.com';
const BACK = 'https://civitai.com';
const opts = { appName: 'Moderator', username: 'alt_account', backUrl: BACK };

const req = (path: string, init: RequestInit = {}) => new Request(`${SELF}${path}`, init);

describe('spokeForbiddenResponse', () => {
  it('a page load gets the wrong-account page naming the account, with switch and back links', async () => {
    const res = spokeForbiddenResponse(
      req('/reports?tab=open', { headers: { 'sec-fetch-mode': 'navigate' } }),
      opts
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toMatch('text/html');
    expect(res.headers.get('location')).toBeNull();
    const html = await res.text();
    expect(html).toContain("alt_account can't use Moderator");
    expect(html).toContain("This account doesn't have access. Switch to an account that does.");
    expect(html).toContain(
      `href="${SELF}/api/auth/authorize?returnUrl=%2Freports%3Ftab%3Dopen&amp;prompt=select_account">Switch account</a>`
    );
    expect(html).toContain(`href="${BACK}">Back to Civitai</a>`);
  });

  it.each([
    ['a fetch', req('/api/reports', { headers: { 'sec-fetch-mode': 'cors' } })],
    [
      'a client navigation data load',
      req('/reports/__data.json', { headers: { 'sec-fetch-mode': 'cors' } }),
    ],
    ['a form post', req('/reports', { method: 'POST', headers: { 'sec-fetch-mode': 'navigate' } })],
  ])('%s keeps its 303 to civitai.com', (_name, request) => {
    const res = spokeForbiddenResponse(request, opts);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(BACK);
  });

  it('escapes the username', async () => {
    const res = spokeForbiddenResponse(req('/', { headers: { accept: 'text/html' } }), {
      ...opts,
      username: '<img src=x onerror=alert(1)>',
    });
    const html = await res.text();
    expect(html).not.toContain('<img');
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; can't use Moderator");
  });

  it('a HEAD page load gets the 403 with no body', async () => {
    const res = spokeForbiddenResponse(
      req('/', { method: 'HEAD', headers: { 'sec-fetch-mode': 'navigate' } }),
      opts
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('');
  });

  it('without a username the page names no one', async () => {
    const res = spokeForbiddenResponse(req('/', { headers: { accept: 'text/html' } }), {
      ...opts,
      username: null,
    });
    expect(await res.text()).toContain("This account can't use Moderator");
  });
});

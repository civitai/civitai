import { isNavigationRequest, spokeSwitchAccountUrl } from './spoke-signin';

/** A top-level page load, the only request that can show a page: a SvelteKit `__data.json` fetch can't. */
export const isDocumentRequest = (request: Request): boolean =>
  isNavigationRequest(request) && !new URL(request.url).pathname.endsWith('/__data.json');

/**
 * A page load that may follow the hub to another account: a top-level document (not an iframe), and not a
 * prefetch or prerender, which would spend the follow on a page nobody sees.
 */
export function isFollowableRequest(request: Request): boolean {
  if (!isDocumentRequest(request)) return false;
  const dest = request.headers.get('sec-fetch-dest');
  if (dest && dest !== 'document') return false;
  return !request.headers.has('sec-purpose') && !request.headers.has('purpose');
}

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string)
  );

export interface WrongAccountPageOptions {
  /** The app's name as users know it, e.g. `Moderator`. */
  appName: string;
  /** The signed-in account's username. */
  username?: string | null;
  /** Where "Switch account" goes (`spokeSwitchAccountUrl`). */
  switchUrl: string;
  /** Where "Back to Civitai" goes. */
  backUrl: string;
}

/** The page shown to a signed-in user whose account can't use this app. */
export function wrongAccountHtml(opts: WrongAccountPageOptions): string {
  const app = escapeHtml(opts.appName);
  const who = opts.username ? escapeHtml(opts.username) : 'This account';
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${who} can't use ${app}</title>` +
    `<style>:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;` +
    `background:#1a1b1e;color:#c1c2c5;font:15px/1.6 ui-sans-serif,system-ui,sans-serif}` +
    `.card{max-width:28rem;padding:2rem;text-align:center}h1{color:#fff;font-size:1.35rem;margin:0 0 .5rem;` +
    `overflow-wrap:anywhere}p{margin:0 0 1.5rem}.actions{display:flex;gap:.75rem;justify-content:center;` +
    `flex-wrap:wrap}a{display:inline-block;padding:.5rem 1rem;border-radius:.375rem;text-decoration:none;` +
    `font-weight:600}.primary{background:#228be6;color:#fff}.secondary{color:#c1c2c5;border:1px solid #373a40}` +
    `</style></head><body><main class="card"><h1>${who} can't use ${app}</h1>` +
    `<p>This account doesn't have access. Switch to an account that does.</p>` +
    `<div class="actions"><a class="primary" href="${escapeHtml(
      opts.switchUrl
    )}">Switch account</a>` +
    `<a class="secondary" href="${escapeHtml(opts.backUrl)}">Back to Civitai</a></div>` +
    `</main></body></html>`
  );
}

/**
 * The answer to a guard `forbidden` (signed in, but this account can't use the app). A page load gets the
 * wrong-account page; every other request gets a `303` to `backUrl`.
 */
export function spokeForbiddenResponse(
  request: Request,
  opts: { appName: string; username?: string | null; backUrl: string }
): Response {
  if (!isDocumentRequest(request)) {
    return new Response(null, {
      status: 303,
      headers: { location: opts.backUrl, 'cache-control': 'no-store' },
    });
  }
  const html = wrongAccountHtml({ ...opts, switchUrl: spokeSwitchAccountUrl(request.url) });
  return new Response(request.method === 'HEAD' ? null : html, {
    status: 403,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

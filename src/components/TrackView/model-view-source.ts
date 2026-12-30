import type { ModelViewSource } from '~/shared/constants/model-view-source.constants';
import { isCivitaiSiteUrl } from '~/utils/civitai-url';

/**
 * Tag on a notification link that loads a new document (new tab, push, another Civitai host), where
 * nothing in memory can say it was a notification. public/sw.js writes the same tag.
 */
const SOURCE_PARAM = 'viewSource';
const NOTIFICATION_TAG = `${SOURCE_PARAM}=notification`;

// Pages under /user/ that belong to the site, not to a creator called that.
const OWN_USER_PAGES = new Set([
  'account',
  'buzz-dashboard',
  'downloads',
  'earn-potential',
  'inventory',
  'membership',
  'notifications',
  'placements',
  'pool-estimate',
  'referrals',
  'remix-submissions',
  'schedule',
  'sticker-placements',
  'stripe-connect',
  'transactions',
  'vault',
]);

export function modelIdFromPath(pathname: string) {
  const match = /^\/models\/(\d+)(?:\/|$)/.exec(pathname);
  return match ? Number(match[1]) : null;
}

export function sourceFromPath(pathname: string): ModelViewSource {
  const [section, page] = pathname.split('/').filter(Boolean);
  switch (section) {
    case undefined:
    case 'home':
      return 'home';
    case 'models':
      if (!page) return 'models';
      return modelIdFromPath(pathname) ? 'other-model' : 'other';
    case 'search':
      return 'search';
    case 'images':
    case 'posts':
    case 'videos':
      return 'media';
    case 'user':
      return page && !OWN_USER_PAGES.has(page) ? 'profile' : 'other';
    case 'collections':
      return 'collections';
    case 'articles':
      return 'articles';
    case 'generate':
      return 'generator';
    default:
      return 'other';
  }
}

/** The source of a model page opened as a new document. */
export function sourceFromDocument({
  href,
  referrer,
}: {
  href: string;
  referrer: string;
}): ModelViewSource {
  const url = new URL(href);
  if (url.searchParams.get(SOURCE_PARAM) === 'notification') return 'notifications';
  if (!referrer) return 'external';
  let from: URL;
  try {
    from = new URL(referrer);
  } catch {
    return 'external';
  }
  if (from.origin !== url.origin) return isCivitaiSiteUrl(referrer) ? 'other' : 'external';
  // A version opened in a new tab from its own model page.
  if (modelIdFromPath(from.pathname) === modelIdFromPath(url.pathname)) return 'other';
  return sourceFromPath(from.pathname);
}

type Arrival = { modelId: number; source: ModelViewSource };

// The last model page this tab arrived at. Kept rather than worked out when the view is sent: by then
// the model page has rewritten its own address, and an image may be open on top of it.
let arrival: Arrival | null = null;
// A click that knows its source better than the page behind it does.
let pending: Arrival | null = null;

export function resetModelViewSource() {
  pending = null;
  arrival = null;
  if (typeof window === 'undefined') return;
  const modelId = modelIdFromPath(window.location.pathname);
  if (modelId)
    arrival = {
      modelId,
      source: sourceFromDocument({ href: window.location.href, referrer: document.referrer }),
    };
}

// At import, before the router can rewrite the address and drop the tag.
resetModelViewSource();

/** Called on every path change in the tab, before the new page renders. */
export function recordPathChange(from: string, to: string) {
  const marked = pending;
  pending = null;
  const modelId = modelIdFromPath(to);
  if (!modelId || modelId === modelIdFromPath(from)) return;
  arrival = {
    modelId,
    source: marked?.modelId === modelId ? marked.source : sourceFromPath(from),
  };
}

/** Call right before an in-app navigation to `url`. Does nothing unless `url` is a model page. */
export function markModelViewSource(url: string, source: ModelViewSource) {
  const modelId = modelIdFromPath(new URL(url, window.location.origin).pathname);
  pending = modelId ? { modelId, source } : null;
}

export function getModelViewSource(modelId: number) {
  return arrival?.modelId === modelId ? arrival.source : undefined;
}

/** A model link with the notification tag; any other link comes back unchanged. */
export function tagNotificationUrl(url: string) {
  const isAbsolute = /^https?:\/\//i.test(url);
  if (isAbsolute ? !isCivitaiSiteUrl(url) : !url.startsWith('/')) return url;
  if (!modelIdFromPath(new URL(url, 'http://localhost').pathname)) return url;
  const [address, ...hash] = url.split('#');
  const tagged = `${address}${address.includes('?') ? '&' : '?'}${NOTIFICATION_TAG}`;
  return [tagged, ...hash].join('#');
}

/** `asPath` without the tag, or null when it carries none. */
export function withoutSourceTag(asPath: string) {
  const [address, ...hash] = asPath.split('#');
  const [pathname, query] = address.split('?');
  const params = query?.split('&') ?? [];
  const kept = params.filter((param) => !param.startsWith(`${SOURCE_PARAM}=`));
  if (kept.length === params.length) return null;
  return [`${pathname}${kept.length ? `?${kept.join('&')}` : ''}`, ...hash].join('#');
}

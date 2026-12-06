import type { DB } from '@civitai/db-schema/kysely';
import type { Selectable } from 'kysely';
import sanitize from 'sanitize-html';
import { env as clientEnv } from '~/env/client';
import { isMinorMatureImage } from '~/server/common/image-visibility';
import { CIVITAI_IMAGE_HOSTS, isCivitaiImageHost } from '~/server/schema/blocks/civitai-image-url';
import { keysIn, uuidsIn } from '~/server/services/image-url-ownership';
import { servableArticleImage } from '~/shared/utils/article-card-image';
import { isRatingWithinCap } from '~/shared/utils/rating-cap';
import { extractCloudflareUuid, isValidCivitaiImageUrl } from '~/utils/article-helpers';
import { isUUID } from '~/utils/string-helpers';

export type ArticleBodyImageState = Pick<
  Selectable<DB['Image']>,
  | 'url'
  | 'nsfwLevel'
  | 'ingestion'
  | 'needsReview'
  | 'blockedFor'
  | 'tosViolation'
  | 'modelRestricted'
>;

/** Scanned, rated, not awaiting review or blocked, not a violation and not restricted by its base model. */
const isClearedBodyImage = (image: ArticleBodyImageState) =>
  servableArticleImage(image) !== null && !image.tosViolation;

/**
 * What anyone but its owner and mods may get: cleared, and not a minor-flagged image the minor
 * content rule restricts (`isMinorMatureImage`).
 */
export const isServableBodyImage = (image: ArticleBodyImageState & { minor: boolean | null }) =>
  isClearedBodyImage(image) && !isMinorMatureImage(image);

/** The `needsReview` of an image held for csam review. */
export const CSAM_HELD_REVIEW = 'csam';

/** Held for csam review: withheld from everyone but moderators, its owner included. */
export const isCsamHeldBodyImage = (image: Pick<ArticleBodyImageState, 'needsReview'>) =>
  image.needsReview === CSAM_HELD_REVIEW;

/**
 * Cleared body images rated wholly within `browsingLevel` (unrated never is), by uuid. For images
 * `getArticleById` already narrowed to what this viewer may get.
 */
export function servableBodyImageUrls(images: ArticleBodyImageState[], browsingLevel: number) {
  return new Set(
    images
      .filter(
        (image) => isClearedBodyImage(image) && isRatingWithinCap(image.nsfwLevel, browsingLevel)
      )
      .map((image) => image.url)
  );
}

/**
 * Whether a source or link names one of `uuids` (lower-case image urls). `keysIn` reads the uuid
 * however the url spells it, as the browser would resolve it.
 */
export function namesBodyMedia(value: string | undefined, uuids: readonly string[]) {
  return bodyMediaMatcher(uuids)(value);
}

/**
 * `namesBodyMedia` over one list, for many values: each value's keys are read once and looked up in
 * a set, rather than the value being searched once per uuid.
 */
function bodyMediaMatcher(uuids: readonly string[]) {
  const keys = new Set(uuids.filter(isUUID));
  const others = uuids.filter((uuid) => !keys.has(uuid));
  return (value: string | undefined) => {
    if (!value || !uuids.length) return false;
    const lower = value.toLowerCase();
    if (others.some((other) => lower.includes(other))) return true;
    if (!keys.size) return false;
    return (
      uuidsIn(lower).some((key) => keys.has(key)) || keysIn(value).some((key) => keys.has(key))
    );
  };
}

/**
 * Drops every `img` and `edge-media` whose source names a `withheld` uuid and, given `keep`, every
 * one whose uuid is not in it, including one with no uuid. `keepSiteMedia` drops site media naming
 * a uuid not in it: an `img` whose source is on a site host (`siteImageUuids`), and any
 * `edge-media`, which only ever holds site media (one with no uuid is always dropped). An `img` from
 * another host is left. A link naming a withheld uuid loses its href, and so does, given
 * `keepSiteLinks`, a link whose site uuids (`siteImageUuids`, as for an `img`) are not all in it.
 */
export function removeBodyMedia(
  html: string,
  {
    keep,
    keepSiteMedia = keep,
    keepSiteLinks,
    withheld,
  }: {
    keep?: ReadonlySet<string>;
    keepSiteMedia?: ReadonlySet<string>;
    keepSiteLinks?: ReadonlySet<string>;
    withheld: readonly string[];
  }
) {
  const held = withheld.filter(Boolean).map((uuid) => uuid.toLowerCase());
  if (!html || !/<(img|edge-media|a)\b/i.test(html)) return html;
  const siteKeep = keepSiteMedia && siteKeepSet(keepSiteMedia);
  const linkKeep = keepSiteLinks && siteKeepSet(keepSiteLinks);
  const linksKept = !linkKeep || siteLinksAllKept(html, linkKeep);
  if (!keep && !held.length && linksKept && siteMediaAllKept(html, siteKeep)) return html;
  const namesWithheld = bodyMediaMatcher(held);
  const kept = (uuid: string | null | undefined, set = keep) => !set || set.has(uuid ?? '');
  const siteMediumShown = siteMediumKeptIn(siteKeep);
  return sanitize(html, {
    allowedTags: false,
    allowedAttributes: false,
    // Only silences the per-call warning that script and style pass through; output is unchanged
    // (the body as stored, minus media). The result is NOT sanitised: render it through RenderHtml
    // or strip its tags, never insert it as HTML directly.
    allowVulnerableTags: true,
    // Only media is removed; every other href and src is left as stored.
    allowedSchemesAppliedToAttributes: [],
    exclusiveFilter: (frame) => {
      if (frame.tag === 'img') {
        const src = frame.attribs.src ?? '';
        return (
          !kept(extractCloudflareUuid(src)) || !siteMediumShown('img', src) || namesWithheld(src)
        );
      }
      if (frame.tag === 'edge-media') {
        const url = frame.attribs.url ?? '';
        return !siteMediumShown('edge-media', url) || namesWithheld(url);
      }
      return false;
    },
    transformTags: {
      a: (tagName, attribs) => {
        const linkKept =
          !linkKeep || siteImageUuids(attribs.href ?? '').every((uuid) => linkKeep.has(uuid));
        if (linkKept && !namesWithheld(attribs.href)) return { tagName, attribs };
        const { href: _href, ...rest } = attribs;
        return { tagName, attribs: rest };
      },
    },
  });
}

const EDGE_MEDIA_TAG = /<edge-media\b[^>]*>/gi;
const URL_ATTRIBUTE = /\burl\s*=/gi;
const BARE_UUID_URL = /\surl="([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const IMG_TAG = /<img\b[^>]*>/gi;
const SRC_ATTRIBUTE = /\bsrc\s*=/gi;
const PLAIN_SRC = /\ssrc="([^"<>&]*)"/i;
const A_TAG = /<a\b[^>]*>/gi;
const HREF_ATTRIBUTE = /\bhref\s*=/gi;
const PLAIN_HREF = /\shref="([^"<>&]*)"/i;

/**
 * Whether the parser's tag can end where the scan's does: no single quote, and balanced double
 * quotes, so no `>` sits inside an attribute value with more attributes after it.
 */
const tagEndsPlainly = (tag: string) => !tag.includes("'") && tag.split('"').length % 2 === 1;

/**
 * Whether every link plainly names one href whose site uuids `linkKeep` holds, so the parse can be
 * skipped. Anything it cannot read that way, a link with no href included, answers false and gets
 * the full parse.
 */
function siteLinksAllKept(html: string, linkKeep: ReadonlySet<string>) {
  for (const [tag] of html.matchAll(A_TAG)) {
    const href = PLAIN_HREF.exec(tag)?.[1];
    if (href === undefined || !tagEndsPlainly(tag) || tag.match(HREF_ATTRIBUTE)?.length !== 1)
      return false;
    if (!siteImageUuids(href).every((uuid) => linkKeep.has(uuid))) return false;
  }
  return true;
}

/**
 * Whether every `edge-media` plainly names one bare uuid that `siteKeep` (lower-case, if given)
 * holds, and, given `siteKeep`, every `img` plainly names one source whose site uuids it holds, so
 * the parse can be skipped. Anything it cannot read that way answers false and gets the full parse.
 */
function siteMediaAllKept(html: string, siteKeep: ReadonlySet<string> | undefined) {
  for (const [tag] of html.matchAll(EDGE_MEDIA_TAG)) {
    const uuid = BARE_UUID_URL.exec(tag)?.[1];
    if (!uuid || !tagEndsPlainly(tag) || tag.match(URL_ATTRIBUTE)?.length !== 1) return false;
    if (siteKeep && !siteKeep.has(uuid.toLowerCase())) return false;
  }
  if (!siteKeep) return true;
  for (const [tag] of html.matchAll(IMG_TAG)) {
    const src = PLAIN_SRC.exec(tag)?.[1];
    if (src === undefined || !tagEndsPlainly(tag) || tag.match(SRC_ATTRIBUTE)?.length !== 1)
      return false;
    if (!siteImageUuids(src).every((uuid) => siteKeep.has(uuid))) return false;
  }
  return true;
}

/** The hosts serving site images: those `isValidCivitaiImageUrl` names, and each site domain's. */
function isSiteImageHost(url: URL) {
  const host = url.hostname;
  return (
    isValidCivitaiImageUrl(url.href) || isCivitaiImageHost(host) || host === configuredImageHost()
  );
}

function configuredImageHost() {
  try {
    return new URL(clientEnv.NEXT_PUBLIC_IMAGE_LOCATION).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * The url's path, then each percent-decoding of it that reads differently (a bounded number);
 * undefined when a decoding fails, as a lenient decoder could read the rest another way.
 */
function pathForms(url: URL) {
  const forms = [url.pathname];
  for (let pass = 0; pass < 8; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(forms[forms.length - 1]);
    } catch {
      return undefined;
    }
    if (next === forms[forms.length - 1]) break;
    forms.push(next);
  }
  return forms;
}

/** A separator a decoding hop could read: an encoded slash, or a backslash in any form. */
const SEPARATOR_HIDDEN = /%2f|%5c|\\/i;
const DOT_SEGMENT = /(^|\/)\.{1,2}(\/|$)/;
/** The second segment of an absolute path, as the request names it: empty segments count. */
const secondSegment = (path: string) => {
  const [, first, second] = path.split('/');
  return first ? second : undefined;
};

/**
 * The uuid the CDN serves for `url` (`/<account>/<uuid>/...`), lower-cased: only when its path reads
 * the same raw and decoded, and no form of it hides a separator or gains a dot segment by decoding,
 * so no decoding hop can name another.
 */
function servedUuid(url: URL) {
  const forms = pathForms(url);
  if (!forms) return undefined;
  if (forms.some((form) => SEPARATOR_HIDDEN.test(form) || DOT_SEGMENT.test(form))) return undefined;
  const raw = secondSegment(forms[0]);
  if (!raw || !isUUID(raw) || secondSegment(forms[forms.length - 1]) !== raw) return undefined;
  return raw.toLowerCase();
}

/**
 * The uuids, lower-cased, an `img` source names when the browser would fetch it from a site host,
 * resolved against the site as a relative source is: the uuid served (`servedUuid`) alone when it
 * is plain, otherwise every uuid the source names, read as `keysIn` reads a key, however the url
 * spells it. None for another host.
 */
export function siteImageUuids(src: string) {
  const url = siteImageUrl(src);
  if (!url) return [];
  const served = servedUuid(url);
  return served ? [served] : uuidKeysIn(src);
}

/** `src` resolved as the browser resolves it, when that is on a site image host. */
function siteImageUrl(src: string) {
  let url: URL;
  try {
    url = new URL(src, 'https://civitai.com');
  } catch {
    return undefined;
  }
  // A host with a trailing dot names the same host.
  url.hostname = url.hostname.replace(/\.+$/, '');
  return isSiteImageHost(url) ? url : undefined;
}

/** `keepSiteMedia` as `removeBodyMedia` matches it: each url, and the uuids it names, lower-cased. */
function siteKeepSet(keepSiteMedia: ReadonlySet<string>) {
  return new Set([...keepSiteMedia].flatMap((url) => [url.toLowerCase(), ...uuidKeysIn(url)]));
}

/**
 * Whether `removeBodyMedia` keeps one `img` or `edge-media` for a viewer whose kept site media is
 * `keepSiteMedia` (urls): an `img` on another host, or whose site uuids are all kept; an
 * `edge-media` whose uuid is kept. Anything else is left.
 */
export function siteMediumKept(keepSiteMedia: ReadonlySet<string>) {
  return siteMediumKeptIn(siteKeepSet(keepSiteMedia));
}

function siteMediumKeptIn(siteKeep: ReadonlySet<string> | undefined) {
  const siteKept = (uuid: string) => !siteKeep || siteKeep.has(uuid.toLowerCase());
  return (tag: string, src: string) => {
    if (tag === 'img') return !siteKeep || siteImageUuids(src).every(siteKept);
    if (tag !== 'edge-media') return true;
    const uuid = extractCloudflareUuid(src);
    return !!uuid && siteKept(uuid);
  };
}

/**
 * The uuid, lower-cased, that alone says which image one `img` or `edge-media` shows: an
 * `edge-media` url that is a bare uuid, or the plain `servedUuid` of a source on an image CDN host.
 * Undefined for any other source (an absolute `edge-media` url is fetched as written), which only
 * its exact spelling identifies.
 */
export function servedMediumKey(tag: string, src: string) {
  if (tag === 'edge-media' && isUUID(src)) return src.toLowerCase();
  if (tag !== 'img' && tag !== 'edge-media') return undefined;
  const url = siteImageUrl(src);
  if (!url || !isImageCdnHost(url.hostname.toLowerCase())) return undefined;
  return servedUuid(url);
}

/** The `siteImageUuids` of every link in `html`, read as `removeBodyMedia` reads a link. */
export function siteLinkUuidsIn(html: string) {
  const uuids = new Set<string>();
  if (!html || !/<a\b/i.test(html)) return [];
  sanitize(html, {
    allowedTags: false,
    allowedAttributes: false,
    allowVulnerableTags: true,
    allowedSchemesAppliedToAttributes: [],
    transformTags: {
      a: (tagName, attribs) => {
        for (const uuid of siteImageUuids(attribs.href ?? '')) uuids.add(uuid);
        return { tagName, attribs };
      },
    },
  });
  return [...uuids];
}

function isImageCdnHost(host: string) {
  return CIVITAI_IMAGE_HOSTS.some((h) => host === `image.${h}`) || host === configuredImageHost();
}

/** The uuid-shaped keys a url names, lower-cased, read as `keysIn` reads them. */
function uuidKeysIn(url: string) {
  const keys = [...uuidsIn(url.toLowerCase()), ...keysIn(url)].filter(isUUID);
  return [...new Set(keys.map((key) => key.toLowerCase()))];
}

/**
 * The body a reader who is neither its owner nor a moderator is served, and the body images it
 * keeps: servable ones not in `hiddenIds` (the report-listed images this reader may not see).
 * Site media whose uuid is not a kept body image leaves the body, and so does media naming a uuid
 * in `rowUrls` (urls that have an `Image` row) that is not one of `bodyImages` however its source
 * spells it, and a body image not owned by `ownerId`. A link to a site image not kept is shown
 * as text.
 */
export function readerArticleBody<
  T extends ArticleBodyImageState & { id: number; userId?: number; minor: boolean | null }
>(
  content: string,
  bodyImages: T[],
  hiddenIds: ReadonlySet<number>,
  { rowUrls = new Set(), ownerId }: { rowUrls?: ReadonlySet<string>; ownerId?: number } = {}
) {
  const kept = bodyImages.filter(
    (image) =>
      !hiddenIds.has(image.id) &&
      isServableBodyImage(image) &&
      (ownerId === undefined || image.userId === ownerId)
  );
  const keptUrls = new Set(kept.map((image) => image.url));
  const linked = new Set(bodyImages.map((image) => image.url.toLowerCase()));
  const withheld = [
    ...bodyImages.filter((image) => !kept.includes(image)).map((image) => image.url),
    ...[...rowUrls].filter((url) => !linked.has(url.toLowerCase())),
  ];
  return {
    kept,
    content: removeBodyMedia(content, {
      withheld,
      keepSiteMedia: keptUrls,
      keepSiteLinks: keptUrls,
    }),
  };
}

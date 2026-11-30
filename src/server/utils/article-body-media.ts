import type { DB } from '@civitai/db-schema/kysely';
import type { Selectable } from 'kysely';
import sanitize from 'sanitize-html';
import { isMinorMatureImage } from '~/server/common/image-visibility';
import { keysIn, uuidsIn } from '~/server/services/image-url-ownership';
import { servableArticleImage } from '~/shared/utils/article-card-image';
import { isRatingWithinCap } from '~/shared/utils/rating-cap';
import { extractCloudflareUuid } from '~/utils/article-helpers';

export type ArticleBodyImageState = Pick<
  Selectable<DB['Image']>,
  'url' | 'nsfwLevel' | 'ingestion' | 'needsReview' | 'tosViolation' | 'modelRestricted'
>;

/** Scanned, rated, not awaiting review, not a violation and not restricted by its base model. */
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

const KEY_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `namesBodyMedia` over one list, for many values: each value is scanned once and its keys looked
 * up in a set, so the cost does not grow with the list.
 */
function bodyMediaMatcher(uuids: readonly string[]) {
  const keys = new Set(uuids.filter((uuid) => KEY_SHAPE.test(uuid)));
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
 * one whose uuid is not in it, including one with no uuid. `keepEdgeMedia` does the same for
 * `edge-media` alone, which only ever holds site media; one with no uuid is always dropped. A link
 * naming a withheld uuid loses its href.
 */
export function removeBodyMedia(
  html: string,
  {
    keep,
    keepEdgeMedia = keep,
    withheld,
  }: {
    keep?: ReadonlySet<string>;
    keepEdgeMedia?: ReadonlySet<string>;
    withheld: readonly string[];
  }
) {
  const held = withheld.filter(Boolean).map((uuid) => uuid.toLowerCase());
  if (!html || !/<(img|edge-media|a)\b/i.test(html)) return html;
  if (!keep && !held.length && edgeMediaAllKept(html, keepEdgeMedia)) return html;
  const namesWithheld = bodyMediaMatcher(held);
  const kept = (uuid: string | null | undefined, set = keep) => !set || set.has(uuid ?? '');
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
        return !kept(extractCloudflareUuid(src)) || namesWithheld(src);
      }
      if (frame.tag === 'edge-media') {
        const url = frame.attribs.url ?? '';
        const uuid = extractCloudflareUuid(url);
        return !uuid || !kept(uuid, keepEdgeMedia) || namesWithheld(url);
      }
      return false;
    },
    transformTags: {
      a: (tagName, attribs) => {
        if (!namesWithheld(attribs.href)) return { tagName, attribs };
        const { href: _href, ...rest } = attribs;
        return { tagName, attribs: rest };
      },
    },
  });
}

const EDGE_MEDIA_TAG = /<edge-media\b[^>]*>/gi;
const URL_ATTRIBUTE = /\burl\s*=/gi;
const BARE_UUID_URL = /\surl="([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;

/**
 * Whether every `edge-media` plainly names one bare uuid that `keepEdgeMedia` (if given) holds, so
 * the parse can be skipped. Anything it cannot read that way answers false and gets the full parse.
 */
function edgeMediaAllKept(html: string, keepEdgeMedia: ReadonlySet<string> | undefined) {
  for (const [tag] of html.matchAll(EDGE_MEDIA_TAG)) {
    const uuid = BARE_UUID_URL.exec(tag)?.[1];
    if (!uuid || tag.match(URL_ATTRIBUTE)?.length !== 1) return false;
    if (keepEdgeMedia && !keepEdgeMedia.has(uuid)) return false;
  }
  return true;
}

/**
 * The body a reader who is neither its owner nor a moderator is served, and the body images it
 * keeps: servable ones not in `hiddenIds` (the report-listed images this reader may not see).
 * Media naming a uuid in `rowUrls` (urls that have an `Image` row) that is not one of `bodyImages`
 * leaves the body too, and so does a body image not owned by `ownerId`; media whose uuid has no row
 * at all is left as stored.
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
  const linked = new Set(bodyImages.map((image) => image.url.toLowerCase()));
  const withheld = [
    ...bodyImages.filter((image) => !kept.includes(image)).map((image) => image.url),
    ...[...rowUrls].filter((url) => !linked.has(url.toLowerCase())),
  ];
  return {
    kept,
    content: removeBodyMedia(content, {
      withheld,
      keepEdgeMedia: new Set(kept.map((image) => image.url)),
    }),
  };
}

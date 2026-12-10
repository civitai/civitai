import { serverCopyImageSql, storedKeySql } from '@civitai/db-queries/content-deletion';
import { Prisma } from '@prisma/client';
import { sql } from 'kysely';
import { TRPCError } from '@trpc/server';
import type { NextApiResponse } from 'next';
import { clickhouse } from '~/server/clickhouse/client';
import { escapeClickhouseString } from '~/server/clickhouse/escape';
import { dbWrite } from '~/server/db/client';
import { toPrismaSql } from '~/server/db/prisma-sql-kysely';
import { env } from '~/env/server';
import { logToAxiom } from '~/server/logging/client';
import { registerCounterWithLabels } from '~/server/prom/client';
import type { RedisKeyTemplateCache, RedisKeyTemplateSys } from '~/server/redis/client';
import {
  REDIS_KEYS,
  REDIS_SYS_KEYS,
  redis,
  sysRedis,
  withSysReadDeadline,
} from '~/server/redis/client';
import { backoffDelay } from '~/utils/backoff';
import { startUploadBytesCheck } from '~/server/services/upload-bytes-check';
import { sleep } from '~/utils/errorHandling';

/** Shown when a client-supplied image url cannot be used. Keep it actionable. */
export const COVER_IMAGE_UNAVAILABLE_MESSAGE =
  'This cover image is no longer available. Please re-upload it.';

export const ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE =
  'One of the images in this article is no longer available. Please re-upload it.';

export const ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE =
  'One of the links in this article points to an image that is no longer available. Please remove it.';

export const imageUrlUnavailableError = (message = COVER_IMAGE_UNAVAILABLE_MESSAGE) =>
  new TRPCError({ code: 'BAD_REQUEST', message });

export const UNFINISHED_UPLOAD_MESSAGE =
  "An image didn't finish uploading. Remove it and add it again.";

// After the leading control characters and spaces a url parser drops.
const SCHEME = /^[\x00-\x20]*([a-z][a-z0-9+.-]*):/i;

/**
 * A url with a scheme other than http(s), such as the `blob:` url a browser shows for a file
 * before its upload finishes. It names no stored object, so it holds no upload key.
 */
export function isUnfinishedUploadUrl(url: string | null | undefined) {
  const scheme = urlScheme(url);
  return !!scheme && scheme !== 'http' && scheme !== 'https';
}

/** The url's scheme, lowercased, as a url parser reads it; undefined for a relative url or key. */
export function urlScheme(url: string | null | undefined) {
  return url ? SCHEME.exec(compacted(url))?.[1].toLowerCase() : undefined;
}

export const isBareUploadKey = (url: string) => keysIn(url)[0] === url;

export function assertBareUploadKeys(urls: (string | null | undefined)[]) {
  if (urls.some((url) => url != null && !isBareUploadKey(url))) throw imageUrlUnavailableError();
}

/** Refuses a save holding an image url that names no stored object. */
export function assertNoUnfinishedUploads(urls: (string | null | undefined)[]) {
  if (urls.some(isUnfinishedUploadUrl))
    throw new TRPCError({ code: 'BAD_REQUEST', message: UNFINISHED_UPLOAD_MESSAGE });
}

type Db = Prisma.TransactionClient | typeof dbWrite;

export const MAX_KEYS = 64;

const ESCAPE = /%([0-9a-f]{2})/gi;
const MAX_DECODE_PASSES = 8;

const compacted = (value: string) => value.replace(/[\t\r\n]/g, '');

/** A key's length; no shorter string holds one, since decoding and compacting only shorten. */
const KEY_LENGTH = 36;

/**
 * Characters `decodedForms` may decode across calls (each pass over text holding `%`). Past it, `left`
 * goes negative and the forms stop, so the caller must refuse rather than trust what was read.
 */
export type DecodeBudget = { left: number };

/**
 * `value` and each form it takes as its `%XX` escapes are decoded, one pass at a time, each escape
 * on its own, with the characters a url parser drops (tab, CR, LF) removed. Shared with the
 * content-level rater's image-url scan (`doc-rating-media.ts`).
 */
export function decodedForms(value: string, budget?: DecodeBudget) {
  const forms = [compacted(value)];
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    const current = forms[forms.length - 1];
    if (!current.includes('%')) break;
    // Charged before the pass, so a refused input never pays for it.
    if (budget && (budget.left -= current.length) < 0) break;
    const next = compacted(
      current.replace(ESCAPE, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    );
    if (next === current) break;
    forms.push(next);
  }
  return forms;
}

/**
 * The stored `Image.url` values that may name the same object as `url`: the url as given, and
 * every key it contains, lowercased. Keys are minted lowercase; a url can carry one in any case,
 * inside a path, percent-encoded or split by characters a url parser drops (tab, CR, LF).
 */
function storedUrlsFor(url: string | null | undefined): string[] {
  const keys = keysIn(url);
  return keys.length ? [url as string, ...keys] : [];
}

const isHex = (c: number) => (c >= 48 && c <= 57) || ((c | 32) >= 97 && (c | 32) <= 102);

/**
 * Every uuid-shaped key in `value` (hex `8-4-4-4-12`, any case), lowercased, in order, overlapping
 * ones too (one key's characters can begin another). Each candidate is anchored on its first dash,
 * so the scan is linear: a regex lookahead at every position costs the length of a key per char.
 */
export function uuidsIn(value: string): string[] {
  const keys: string[] = [];
  const hexRun = (from: number, length: number) => {
    for (let i = from; i < from + length; i++) if (!isHex(value.charCodeAt(i))) return false;
    return true;
  };
  const dashAt = (i: number) => value.charCodeAt(i) === 45;
  for (
    let p = value.indexOf('-', 8);
    p !== -1 && p + 28 <= value.length;
    p = value.indexOf('-', p + 1)
  ) {
    if (
      hexRun(p - 8, 8) &&
      hexRun(p + 1, 4) &&
      dashAt(p + 5) &&
      hexRun(p + 6, 4) &&
      dashAt(p + 10) &&
      hexRun(p + 11, 4) &&
      dashAt(p + 15) &&
      hexRun(p + 16, 12)
    )
      keys.push(value.slice(p - 8, p + 28).toLowerCase());
  }
  return keys;
}

/** The keys in each form, lowercased. */
const keysInForms = (forms: string[]) => forms.flatMap(uuidsIn);

export function keysIn(url: string | null | undefined): string[] {
  return keysInWithin(url);
}

/** `keysIn`, decoding no more than `budget` allows (a separate name: `flatMap(keysIn)` is safe). */
export function keysInWithin(url: string | null | undefined, budget?: DecodeBudget): string[] {
  if (!url || url.length < KEY_LENGTH || isUnfinishedUploadUrl(url)) return [];
  return keysInForms(decodedForms(url, budget));
}

/** A dash as a JSON or HTML escape writes it. */
const ESCAPED_DASH = /\\u002d|&#0*45(?![0-9]);?|&#x0*2d(?![0-9a-f]);?/gi;

/**
 * Every key in free text, which is not a url: no scheme exemption (`Image: https://…` is prose),
 * and dashes written as JSON or HTML escapes read as dashes.
 */
export function keysInText(text: string): string[] {
  return keysInTextWithin(text);
}

/** `keysInText`, decoding no more than `budget` allows: none once it is spent. */
export function keysInTextWithin(text: string, budget?: DecodeBudget): string[] {
  if (text.length < KEY_LENGTH) return [];
  const forms = decodedForms(text.replace(ESCAPED_DASH, '-'), budget);
  if (budget && budget.left < 0) return [];
  return [...new Set(keysInForms(forms))];
}

/** The key a stored shop artwork value names, normalised as `storedUrlsFor` normalises a url. */
export const keyIn = (column: string) => Prisma.raw(storedKeySql(column));

/** True in SQL when the "Image" row aliased `image` is a deal file's or a review's copy (`serverCopyImageSql`). */
export const serverCopySql = (image: string) =>
  toPrismaSql(serverCopyImageSql(sql.ref(`${image}.id`)));

/** Cosmetics outside the shop (event badges and the like) hold no artwork a buyer paid for. */
const soldInShop = Prisma.sql`EXISTS (SELECT 1 FROM "CosmeticShopItem" s WHERE s."cosmeticId" = "Cosmetic".id)`;

/**
 * Set by a shop artwork write: the row being written, `{}` for a new one. Its own key does not count
 * as another row's.
 */
export type ShopArtworkRow = {
  cosmeticId?: number | null;
  shopItemId?: number | null;
  itemDefinitionId?: number | null;
};

/**
 * A client-supplied image url must be one the caller uploaded or already owns: refused when an
 * `Image` row owned by another user has it, or when shop artwork (a cosmetic, a pack cover or a box
 * image) other than `shopRow`'s own already uses it. An image delete removes the object, so a key
 * shared across those rows would take the other row's artwork with it. For the same reason shop
 * artwork (`shopRow` set) is refused on any `Image` row's key, the caller's own included, and must
 * be the bare key, so the stored value is the key an image create looks up. Callers that verify
 * the object exists run this after that check, with the same refusal.
 *
 * `shopArtwork: false` checks `Image` rows only: for urls an article already stores, which a save
 * or rescan must not start refusing.
 */
export async function assertClientImageUrlsUsable({
  urls,
  userId,
  shopRow,
  shopArtwork = true,
  db = dbWrite,
  site = 'unknown',
}: {
  urls: (string | null | undefined)[];
  userId: number;
  shopRow?: ShopArtworkRow;
  shopArtwork?: boolean;
  db?: Db;
  /** The call site, named in the upload bytes check. */
  site?: string;
}) {
  if (shopRow && !shopArtwork)
    throw new Error(
      'assertClientImageUrlsUsable: a shop artwork write needs the shop artwork check'
    );
  assertNoUnfinishedUploads(urls);
  if (
    shopRow &&
    urls.some((url) => url && storedUrlsFor(url).length && storedUrlsFor(url)[1] !== url)
  )
    throw imageUrlUnavailableError();
  const keys = [...new Set(urls.flatMap(storedUrlsFor))];
  if (!keys.length) return;
  // Bounds the lookup; no real image url carries more than a couple of keys.
  if (keys.length > MAX_KEYS) throw imageUrlUnavailableError();
  if (!shopArtwork) {
    // A copied save keeps the upload key as `sourceKey`, so another user's copy still claims it.
    const owned = await db.$queryRaw<unknown[]>`
      SELECT 1 FROM "Image"
      WHERE (url = ANY(${keys}::text[]) OR "sourceKey" = ANY(${keys}::text[]))
        AND ("userId" <> ${userId} OR ${serverCopySql('Image')}) LIMIT 1
    `;
    if (owned.length) throw imageUrlUnavailableError();
  } else if ((await keysOnOtherRows({ keys, userId, shopRow, db, firstOnly: true })).length)
    throw imageUrlUnavailableError();
  startUploadBytesCheck({ keys: urls.flatMap(keysIn), site, db });
}

/**
 * The stored values among `keys` that another user's `Image` row, a server-made copy, or shop artwork
 * other than `shopRow`'s own, already has, whatever that row's state. `firstOnly` stops at the first.
 */
async function keysOnOtherRows({
  keys,
  userId,
  shopRow,
  db,
  firstOnly,
}: {
  keys: string[];
  userId: number;
  shopRow?: ShopArtworkRow;
  db: Db;
  firstOnly: boolean;
}) {
  const rows = await db.$queryRaw<{ key: string }[]>`
    SELECT url AS key FROM "Image" WHERE url = ANY(${keys}::text[])
      AND (${shopRow !== undefined} OR "userId" <> ${userId} OR ${serverCopySql('Image')})
    UNION ALL
    SELECT "sourceKey" FROM "Image" WHERE "sourceKey" = ANY(${keys}::text[])
      AND (${shopRow !== undefined} OR "userId" <> ${userId})
    UNION ALL
    SELECT ${keyIn(`"data"->>'url'`)} FROM "Cosmetic" WHERE ${keyIn(
    `"data"->>'url'`
  )} = ANY(${keys}::text[])
      AND ${soldInShop}
      AND id IS DISTINCT FROM ${shopRow?.cosmeticId ?? null}::int
    UNION ALL
    SELECT ${keyIn(`"meta"->>'coverUrl'`)} FROM "CosmeticShopItem" WHERE ${keyIn(
    `"meta"->>'coverUrl'`
  )} = ANY(${keys}::text[])
      AND id IS DISTINCT FROM ${shopRow?.shopItemId ?? null}::int
    UNION ALL
    SELECT ${keyIn(`"imageUrl"`)} FROM "ItemDefinition" WHERE ${keyIn(
    `"imageUrl"`
  )} = ANY(${keys}::text[])
      AND id IS DISTINCT FROM ${shopRow?.itemDefinitionId ?? null}::int
    UNION ALL
    SELECT url FROM "ImageCdnShopTakedown" WHERE url = ANY(${keys}::text[])
    ${firstOnly ? Prisma.sql`LIMIT 1` : Prisma.empty}
  `;
  return rows.map((row) => row.key);
}

/** The urls among `urls` that name a key shop artwork uses. */
export async function shopArtworkUrls(urls: string[], db: Db = dbWrite): Promise<Set<string>> {
  const keysByUrl = new Map(urls.map((url) => [url, storedUrlsFor(url).slice(1)]));
  const keys = [...new Set([...keysByUrl.values()].flat())];
  if (!keys.length) return new Set();
  const used = await db.$queryRaw<{ key: string }[]>`
    SELECT k AS key FROM unnest(${keys}::text[]) k
    WHERE EXISTS (SELECT 1 FROM "Cosmetic" WHERE ${keyIn(`"data"->>'url'`)} = k AND ${soldInShop})
      OR EXISTS (SELECT 1 FROM "CosmeticShopItem" WHERE ${keyIn(`"meta"->>'coverUrl'`)} = k)
      OR EXISTS (SELECT 1 FROM "ItemDefinition" WHERE ${keyIn(`"imageUrl"`)} = k)
      -- A taken-down listing's art, after the listing is gone: a label still points at it.
      OR EXISTS (SELECT 1 FROM "ImageCdnShopTakedown" WHERE url = k)
  `;
  const usedKeys = new Set(used.map((row) => row.key));
  return new Set(urls.filter((url) => keysByUrl.get(url)?.some((key) => usedKeys.has(key))));
}

export type UploadKeyStore =
  | 'image'
  | 'comic-panel'
  | 'comic-panel-source'
  | 'feedback'
  | 'article-hold'
  | 'content'
  | 'shop';

/**
 * The stores that still read each of `keys` (bare upload keys), for the upload-source sweep. Another
 * row's `sourceKey` alone is not a holder: a copied row never reads its source key, though content
 * linked to it may name it.
 */
export async function uploadSourceKeyHolders(
  keys: string[],
  db: Db = dbWrite
): Promise<Map<string, UploadKeyStore[]>> {
  const holders = new Map<string, UploadKeyStore[]>();
  if (!keys.length) return holders;
  const rows = await db.$queryRaw<{ key: string; store: UploadKeyStore }[]>`
    SELECT url AS key, 'image' AS store FROM "Image" WHERE url = ANY(${keys}::text[])
    UNION
    SELECT ${keyIn(`"imageUrl"`)}, 'comic-panel' FROM "ComicPanel"
      WHERE ${keyIn(`"imageUrl"`)} = ANY(${keys}::text[])
    UNION
    SELECT ${keyIn(`"metadata"->>'sourceImageUrl'`)}, 'comic-panel-source' FROM "ComicPanel"
      WHERE ${keyIn(`"metadata"->>'sourceImageUrl'`)} = ANY(${keys}::text[])
    UNION
    SELECT ${keyIn(`"context"->>'screenshotId'`)}, 'feedback' FROM "Feedback"
      WHERE ${keyIn(`"context"->>'screenshotId'`)} = ANY(${keys}::text[])
    UNION
    SELECT ${keyIn('d')}, 'article-hold' FROM "ArticleContentLinkHold", unnest(deferred) d
      WHERE ${keyIn('d')} = ANY(${keys}::text[])
    UNION
    -- A body that names the key its linked copy was made from still serves that key.
    SELECT i."sourceKey", 'content' FROM "Image" i
      JOIN "ImageConnection" c ON c."imageId" = i.id
      LEFT JOIN "Article" a ON c."entityType" = 'Article' AND a.id = c."entityId"
      LEFT JOIN "Model" m ON c."entityType" IN ('Model', 'ModelSfw') AND m.id = c."entityId"
      WHERE i."sourceKey" = ANY(${keys}::text[])
        AND strpos(lower(concat(a.content, m.description, m."sfwDescription")), i."sourceKey") > 0
  `;
  const add = (key: string, store: UploadKeyStore) =>
    holders.set(key, [...(holders.get(key) ?? []), store]);
  for (const row of rows) add(row.key, row.store);
  for (const key of await shopArtworkUrls(keys, db)) add(key, 'shop');
  return holders;
}

const UPLOAD_KEY_OWNER_TTL_SECONDS = 30 * 24 * 60 * 60;
/** From then, every upload key in a client url needs an issue record or a row of the caller's. */
export const UNRECORDED_KEYS_ACCEPTED_UNTIL = new Date('2026-12-09T16:00:00Z');

const uploadKeyOwnerCounter = registerCounterWithLabels({
  name: 'upload_key_owner_total',
  help: 'Image upload key issue records: writes that needed a retry or failed, reads that failed or were answered by the sysRedis fallback, keys handed out or withheld without one, and unrecorded keys accepted or refused on save.',
  labelNames: ['outcome'] as const,
});

const ownerKey = (key: string) =>
  `${REDIS_KEYS.SYSTEM.UPLOAD_KEY_OWNER}:${key}` as RedisKeyTemplateCache;

/**
 * Issue records written to sysRedis before the move expire 30 days after their write, so the
 * sysRedis fallback finds nothing after this date.
 * 🔴 Delete the fallback (`sysOwnerKey`, its read in `ownersFromRedis`) and
 * `REDIS_SYS_KEYS.SYSTEM.UPLOAD_KEY_OWNER` after this date.
 */
export const UPLOAD_KEY_OWNER_SYS_FALLBACK_UNTIL = new Date('2027-01-01T00:00:00Z');

const sysOwnerKey = (key: string) =>
  `${REDIS_SYS_KEYS.SYSTEM.UPLOAD_KEY_OWNER}:${key}` as RedisKeyTemplateSys;

/** Writes an issue record gets before it is given up on: the write is idempotent, so a retry is safe. */
const RECORD_ATTEMPTS = 3;
const RECORD_RETRY_BASE_MS = 100;
/**
 * Bounds each issue-record read and write: the cluster client's own command deadline is far longer
 * than a request should wait.
 */
const RECORD_DEADLINE_MS = 1_000;

/** Answered, with a 503, instead of an upload key whose issue record could not be written (when refusing is on). */
export const UPLOAD_KEY_UNRECORDED_MESSAGE =
  "We couldn't start this upload. Please try again in a moment.";

/**
 * Records that upload key `key` was issued to `userId`, in the cluster. A failed write is retried,
 * up to `RECORD_ATTEMPTS` writes with a jittered backoff between them, each one bounded by
 * `RECORD_DEADLINE_MS` so a write that never settles cannot hold the request. Never throws: resolves whether
 * the record was written; a route handing the key to a client passes that to
 * `withholdUnrecordedUploadKey`.
 */
export async function recordUploadKeyOwner(key: string, userId: number): Promise<boolean> {
  let error: unknown;
  for (let attempt = 0; attempt < RECORD_ATTEMPTS; attempt++) {
    if (attempt)
      await sleep(
        backoffDelay(attempt - 1, { baseMs: RECORD_RETRY_BASE_MS, jitterMs: RECORD_RETRY_BASE_MS })
      );
    try {
      await withDeadline(
        redis.set(ownerKey(key.toLowerCase()), String(userId), {
          EX: UPLOAD_KEY_OWNER_TTL_SECONDS,
        }),
        RECORD_DEADLINE_MS
      );
      if (attempt) uploadKeyOwnerCounter.inc({ outcome: 'record_retried' });
      return true;
    } catch (e) {
      error = e;
    }
  }
  uploadKeyOwnerCounter.inc({ outcome: 'record_failed' });
  logToAxiom({
    type: 'error',
    name: 'upload-key-owner',
    message: 'Failed to record upload key owner',
    error: (error as Error).message,
    attempts: RECORD_ATTEMPTS,
  });
  return false;
}

/**
 * Whether an upload route withholds a key whose issue record `recordUploadKeyOwner` could not
 * write. With `UPLOAD_KEY_REFUSE_UNRECORDED` off (the default) it returns false and the key is
 * handed out. With it on, it answers a 503 the client can retry and returns true: the route must
 * hand out nothing more.
 */
export function withholdUnrecordedUploadKey(res: NextApiResponse, recorded: boolean) {
  if (recorded) return false;
  if (!env.UPLOAD_KEY_REFUSE_UNRECORDED) {
    uploadKeyOwnerCounter.inc({ outcome: 'issued_unrecorded' });
    return false;
  }
  uploadKeyOwnerCounter.inc({ outcome: 'issue_refused' });
  res.setHeader('Retry-After', '2');
  res.status(503).json({ error: UPLOAD_KEY_UNRECORDED_MESSAGE });
  return true;
}

const ownersIn = (owners: Map<string, number>, keys: string[], values: (string | null)[]) =>
  values.forEach((value, i) => {
    const owner = Number(value);
    if (value && owner) owners.set(keys[i], owner);
  });

/**
 * The issue records of `keys`: the cluster's, then, before `UPLOAD_KEY_OWNER_SYS_FALLBACK_UNTIL`,
 * sysRedis's for the keys the cluster lacks. `readFailed` when either read failed, so a key
 * missing from `owners` may still have a record; the records that were read are kept.
 */
async function ownersFromRedis(keys: string[], now: Date) {
  const owners = new Map<string, number>();
  let readFailed = false;
  try {
    // The cluster client's mGet is one GET per key, never a multi-key command (CROSSSLOT).
    ownersIn(owners, keys, await withDeadline(redis.mGet(keys.map(ownerKey)), RECORD_DEADLINE_MS));
  } catch {
    readFailed = true;
  }
  const missing = keys.filter((k) => !owners.has(k));
  if (missing.length && now < UPLOAD_KEY_OWNER_SYS_FALLBACK_UNTIL) {
    try {
      const before = owners.size;
      ownersIn(owners, missing, await withSysReadDeadline(sysRedis.mGet(missing.map(sysOwnerKey))));
      // Shows when the fallback stops finding records, so it can be deleted.
      if (owners.size > before) uploadKeyOwnerCounter.inc({ outcome: 'record_sys_fallback_hit' });
    } catch {
      readFailed = true;
    }
  }
  if (readFailed) uploadKeyOwnerCounter.inc({ outcome: 'record_read_failed' });
  return { owners, readFailed };
}

const CLICKHOUSE_LOOKUP_DEADLINE_MS = 2_000;

function withDeadline<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function ownersFromClickhouse(keys: string[]) {
  const owners = new Map<string, number>();
  if (!keys.length) return { owners, failed: false };
  // Unconfigured is unread: the log may hold the only record of a key.
  if (!clickhouse) return { owners, failed: true };
  try {
    const list = keys.map((k) => `'${escapeClickhouseString(k)}'`).join(',');
    const rows = await withDeadline(
      // The alias must not be `userId`: ClickHouse would resolve the WHERE column to the aggregate.
      clickhouse.$query<{ key: string; owner: number }>(`
        SELECT key, any(userId) AS owner
        FROM imageUploadRequests
        WHERE key IN (${list}) AND userId != 0
        GROUP BY key
      `),
      CLICKHOUSE_LOOKUP_DEADLINE_MS
    );
    // userId 0: the session lookup failed when the key was issued.
    for (const { key, owner } of rows) if (Number(owner)) owners.set(key, Number(owner));
    return { owners, failed: false };
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'upload-key-owner',
      message: 'Failed to read the upload request log',
      error: (e as Error).message,
    });
    return { owners, failed: true };
  }
}

type KeyIssuerArgs = {
  urls: (string | null | undefined)[];
  userId: number;
  alsoIssuedTo?: number;
  db?: Db;
  /** Read the request log for every key, not only those the issue record lacks. */
  readLogForAll?: boolean;
  /** Most keys one call reads (`MAX_KEYS` by default); past it the result is `tooMany`. */
  maxKeys?: number;
  /** When the issue records are read: decides whether the sysRedis fallback is read. */
  now?: Date;
};

/**
 * The keys among `keys` with an issue record or a logged upload request, i.e. minted by the current
 * upload path, and to one of `issuedTo` when given. A store that cannot be read records nothing,
 * so its keys are left out.
 */
export async function recordedKeys(
  keys: string[],
  { issuedTo, now = new Date() }: { issuedTo?: number[]; now?: Date } = {}
) {
  const { owners, readFailed } = await recordedKeyOwners(keys, { now });
  const recorded = new Set(
    [...owners].filter(([, owner]) => !issuedTo || issuedTo.includes(owner)).map(([key]) => key)
  );
  return { recorded, readFailed };
}

/**
 * The user each of `keys` was issued to, by its issue record or else its logged upload request;
 * keys with neither are absent. Keyed as given.
 */
export async function recordedKeyOwners(keys: string[], { now = new Date() }: { now?: Date } = {}) {
  const owners = new Map<string, number>();
  let readFailed = false;
  // Looked up MAX_KEYS at a time, as keyIssuers caps one lookup.
  for (let i = 0; i < keys.length; i += MAX_KEYS) {
    const chunk = keys.slice(i, i + MAX_KEYS);
    // Records are written lowercased; the key is returned as given.
    const lower = [...new Set(chunk.map((k) => k.toLowerCase()))];
    const fromRecord = await ownersFromRedis(lower, now);
    const logged = await ownersFromClickhouse(lower.filter((k) => !fromRecord.owners.has(k)));
    readFailed ||= fromRecord.readFailed || logged.failed;
    const found = new Map([...fromRecord.owners, ...logged.owners]);
    for (const key of chunk) {
      const owner = found.get(key.toLowerCase());
      if (owner !== undefined) owners.set(key, owner);
    }
  }
  return { owners, readFailed };
}

/**
 * The upload keys in `urls` that were issued to someone other than `userId` and `alsoIssuedTo`, or
 * that a deal file's or a review's copy stores, and those with no issue record and no `Image` row
 * of theirs.
 */
export async function keyIssuers({
  urls,
  userId,
  alsoIssuedTo,
  db = dbWrite,
  readLogForAll = false,
  maxKeys = MAX_KEYS,
  now = new Date(),
}: KeyIssuerArgs) {
  const allowed = [userId, ...(alsoIssuedTo ? [alsoIssuedTo] : [])];
  const keys = [...new Set(urls.flatMap(keysIn))];
  const result = {
    tooMany: false,
    issuedToOthers: [] as string[],
    unrecorded: [] as string[],
    /** The issue record could not be read, so `unrecorded` may hold recorded keys. */
    recordReadFailed: false,
    /** The upload request log could not be read, so `unrecorded` may hold logged keys. */
    requestLogReadFailed: false,
  };
  if (!keys.length) return result;
  if (keys.length > maxKeys) return { ...result, tooMany: true };

  const { owners, readFailed } = await ownersFromRedis(keys, now);
  result.recordReadFailed = readFailed;
  const unrecorded = keys.filter((k) => !owners.has(k));
  const logged = await ownersFromClickhouse(readLogForAll ? keys : unrecorded);
  result.requestLogReadFailed = logged.failed;
  for (const [key, owner] of logged.owners) if (!owners.has(key)) owners.set(key, owner);
  const issuedToOthers = new Set(
    [...owners].filter(([, o]) => !allowed.includes(o)).map(([k]) => k)
  );

  // A row may store the key bare or as the url given.
  const urlsByKey = new Map(keys.map((k) => [k, [k]]));
  for (const url of urls) {
    if (!url) continue;
    for (const key of keysIn(url)) urlsByKey.get(key)?.push(url);
  }
  const candidates = [...new Set([...urlsByKey.values()].flat())];
  const rows = await db.$queryRaw<{ url: string; copy: boolean }[]>`
    SELECT url, ${serverCopySql('Image')} AS "copy" FROM "Image"
    WHERE url = ANY(${candidates}::text[])
      AND ("userId" = ANY(${allowed}::int[]) OR ${serverCopySql('Image')})
  `;
  const named = (urlSet: Set<string>) => (k: string) =>
    urlsByKey.get(k)!.some((u) => urlSet.has(u));
  // A server-made copy's key is no one's to name, however it was issued.
  const copyUrls = new Set(rows.filter((r) => r.copy).map((r) => r.url));
  for (const key of keys.filter(named(copyUrls))) issuedToOthers.add(key);
  result.issuedToOthers = [...issuedToOthers];

  const ownUrls = new Set(rows.filter((r) => !r.copy).map((r) => r.url));
  result.unrecorded = keys.filter(
    (k) => !owners.has(k) && !issuedToOthers.has(k) && !named(ownUrls)(k)
  );
  return result;
}

/**
 * The keys a client save at `now` refuses on their issue records: those issued to another user,
 * and the unrecorded ones when `refuseUnrecorded`. A save refuses if any key is refused.
 */
export function issuerRefusals(issuers: Awaited<ReturnType<typeof keyIssuers>>, now: Date) {
  // With neither store read, no key's issuee is known.
  const refuseUnrecorded =
    now >= UNRECORDED_KEYS_ACCEPTED_UNTIL ||
    (issuers.recordReadFailed && issuers.requestLogReadFailed);
  return {
    refuseUnrecorded,
    refused: [...issuers.issuedToOthers, ...(refuseUnrecorded ? issuers.unrecorded : [])],
  };
}

/**
 * Every upload key in a client-supplied url must have been issued to the caller (or to
 * `alsoIssuedTo`); a key issued to another user is refused with the generic refusal.
 */
export async function assertClientKeysIssuedToCaller({
  now = new Date(),
  site = 'unknown',
  ...args
}: KeyIssuerArgs & { now?: Date; site?: string }) {
  const { userId } = args;
  assertNoUnfinishedUploads(args.urls);
  const issuers = await keyIssuers({ ...args, now });
  const { tooMany, issuedToOthers, unrecorded: remaining, requestLogReadFailed } = issuers;
  if (tooMany || issuedToOthers.length) throw imageUrlUnavailableError();
  const startCheck = () =>
    startUploadBytesCheck({ keys: args.urls.flatMap(keysIn), site, db: args.db });
  if (!remaining.length) return startCheck();

  if (issuerRefusals(issuers, now).refuseUnrecorded) {
    uploadKeyOwnerCounter.inc({
      outcome: requestLogReadFailed ? 'request_log_unavailable' : 'unrecorded_refused',
    });
    throw imageUrlUnavailableError();
  }
  uploadKeyOwnerCounter.inc({
    outcome: requestLogReadFailed ? 'request_log_unavailable_accepted' : 'unrecorded_accepted',
  });
  logToAxiom({
    type: 'info',
    name: 'upload-key-unrecorded',
    message: 'Accepted an upload key with no issue record',
    userId,
    keys: remaining.join(','),
    ...(requestLogReadFailed && { reason: 'request_log_unavailable' }),
  });
  startCheck();
}

/**
 * The upload keys among `keys` (bare keys, as a draft stores them) that a client save by `userId`
 * would refuse once unrecorded keys are refused, whatever the date. A lookup that fails marks
 * nothing; the save still decides. Writes nothing.
 */
export async function clientKeysToReupload({
  keys,
  userId,
  now = new Date(),
}: {
  keys: string[];
  userId: number;
  now?: Date;
}) {
  uploadKeyOwnerCounter.inc({ outcome: 'draft_check' });
  if (keys.length > MAX_KEYS) return keys;
  const at = now < UNRECORDED_KEYS_ACCEPTED_UNTIL ? UNRECORDED_KEYS_ACCEPTED_UNTIL : now;
  // Every key reaches the request log, so whether it failed does not depend on which keys were sent.
  const issuers = await keyIssuers({ urls: keys, userId, readLogForAll: true, now });
  // Marked only from records that were read, or a key of another user's would differ from an absent one.
  if (issuers.recordReadFailed || issuers.requestLogReadFailed) return [];
  const refused = new Set(issuerRefusals(issuers, at).refused);
  // The row check a save runs, once for all the keys.
  const stored = new Map(keys.map((key) => [key, storedUrlsFor(key)]));
  const onOtherRows = new Set(
    await keysOnOtherRows({
      keys: [...new Set([...stored.values()].flat())],
      userId,
      db: dbWrite,
      firstOnly: false,
    })
  );
  return keys.filter(
    (key) => refused.has(key.toLowerCase()) || stored.get(key)!.some((v) => onOtherRows.has(v))
  );
}

async function ownersFromShopArtwork(keys: string[], db: Db) {
  const owners = new Map<string, number>();
  if (!keys.length) return owners;
  const rows = await db.$queryRaw<{ key: string; userId: number }[]>`
    SELECT key, "userId" FROM "ShopArtworkKeyOwner" WHERE key = ANY(${keys}::text[])
  `;
  for (const { key, userId } of rows) owners.set(key, userId);
  return owners;
}

/**
 * The owner each key's issue record names: the record, then shop artwork's copy of it, then the
 * upload request log. No row of anyone's counts. `failed`: a read failed, so a key missing from
 * `owners` may still have a record.
 */
export async function keyIssueRecords(keys: string[], db: Db = dbWrite, now = new Date()) {
  const recorded = await ownersFromRedis(keys, now);
  const kept = await ownersFromShopArtwork(
    keys.filter((k) => !recorded.owners.has(k)),
    db
  );
  for (const [key, owner] of kept) recorded.owners.set(key, owner);
  const logged = await ownersFromClickhouse(keys.filter((k) => !recorded.owners.has(k)));
  for (const [key, owner] of logged.owners) recorded.owners.set(key, owner);
  return { owners: recorded.owners, failed: recorded.readFailed || logged.failed };
}

/**
 * Shop artwork: each url must be a bare upload key with an issue record naming `userId` or
 * `alsoIssuedTo`. Unlike `assertClientKeysIssuedToCaller`, a row of theirs is no proof and an
 * unrecorded key is refused at once. Each proven key's owner is kept, so the proof outlives the
 * record and the log.
 */
export async function assertShopArtworkKeysIssued({
  urls,
  userId,
  alsoIssuedTo,
  db = dbWrite,
}: KeyIssuerArgs) {
  const allowed = [userId, ...(alsoIssuedTo ? [alsoIssuedTo] : [])];
  assertNoUnfinishedUploads(urls);
  const given = urls.filter((url): url is string => !!url);
  // Shop artwork is stored as the bare key the upload issued, never as a url.
  assertBareUploadKeys(given);
  const keys = [...new Set(given)];
  if (!keys.length) return;
  if (keys.length > MAX_KEYS) throw imageUrlUnavailableError();

  const { owners, failed } = await keyIssueRecords(keys, db);
  if ([...owners.values()].some((owner) => !allowed.includes(owner)))
    throw imageUrlUnavailableError();
  if (owners.size) {
    const proven = [...owners];
    await db.$executeRaw`
      INSERT INTO "ShopArtworkKeyOwner" (key, "userId")
      SELECT * FROM unnest(${proven.map(([k]) => k)}::text[], ${proven.map(([, o]) => o)}::int[])
      ON CONFLICT (key) DO NOTHING
    `;
  }

  if (keys.every((k) => owners.has(k))) return;
  uploadKeyOwnerCounter.inc({
    outcome: failed ? 'shop_request_log_unavailable' : 'shop_unrecorded_refused',
  });
  throw imageUrlUnavailableError();
}

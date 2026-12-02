/**
 * The read-only source view of a published app (`/apps/source/<slug>`): the file tree, a file's
 * text and a zip download of the ONE commit its owner published (`app-source-publish.service`),
 * read from the private source repo with the platform's own credentials. No history and no other
 * branch is served.
 *
 * Who may read it is the store detail's own gate (`resolveStoreVisibleListingRef`), passed in by
 * the caller as {@link ListingGate} and asked FIRST: a listing the viewer may not see answers the
 * same NOT_FOUND as one with no published source, before anything is read.
 */

import { randomBytes } from 'crypto';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'stream/web';
import type { NextApiResponse } from 'next';
import { TRPCError } from '@trpc/server';
import { CacheTTL } from '~/server/common/constants';
import { logToAxiom, safeError } from '~/server/logging/client';
import { SOURCE_MAX_TOTAL_BYTES } from '~/server/services/blocks/app-source-repo.plan';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { dbWrite } from '~/server/db/client';
import { readSourcePublication } from '~/server/services/blocks/app-source-publish.service';
import { FORGEJO_SOURCE_ORG } from '~/server/services/blocks/forgejo-orgs';
import { fetchThroughCache } from '~/server/utils/cache-helpers';

export const SOURCE_NOT_PUBLISHED_MESSAGE = "This app's source is not public.";
export const SOURCE_FILE_NOT_FOUND_MESSAGE = 'No such file in this app’s source.';
/** The largest file the view shows as text; a larger one is offered in the zip only. */
export const SOURCE_VIEW_TEXT_MAX_BYTES = 256 * 1024;
/** How long a zip download ticket is good for, in seconds. Single use. */
export const SOURCE_ZIP_TICKET_TTL_SECONDS = 60;

export type SourceViewFile =
  | { path: string; kind: 'text'; size: number; content: string }
  | { path: string; kind: 'binary' | 'too-large'; size: number };

export type SourceView = {
  slug: string;
  /** The published commit. */
  sha: string;
  publishedAt: string;
  /** Every file of that commit, sorted. */
  paths: string[];
  /** The file asked for, when one was. */
  file: SourceViewFile | null;
};

/**
 * The listing `slug` names, when the viewer may see its store detail; `null` otherwise. The router
 * passes the store detail's own gate, bound to the request.
 */
export type ListingGate = (slug: string) => Promise<{ id: string; slug: string } | null>;

const notPublished = () =>
  new TRPCError({ code: 'NOT_FOUND', message: SOURCE_NOT_PUBLISHED_MESSAGE });

/** NUL in the first 8000 bytes: git's own text-or-binary test. */
function isBinary(content: Buffer): boolean {
  return content.subarray(0, 8000).includes(0);
}

type TreeEntry = { sha: string; size: number | null };

async function publishedTree(slug: string, sha: string): Promise<Record<string, TreeEntry>> {
  return fetchThroughCache(
    `${REDIS_KEYS.BLOCKS.SOURCE_VIEW}:tree:${slug}:${sha}`,
    async () => {
      const { listRepoTreeEntriesAtRef } = await import('~/server/services/blocks/forgejo.service');
      return Object.fromEntries(await listRepoTreeEntriesAtRef(slug, sha, FORGEJO_SOURCE_ORG));
    },
    { ttl: CacheTTL.hour }
  );
}

async function publishedFile(
  slug: string,
  path: string,
  entry: TreeEntry
): Promise<SourceViewFile> {
  // Never read a blob the tree says is too large to show (or does not size).
  if (entry.size === null || entry.size > SOURCE_VIEW_TEXT_MAX_BYTES)
    return { path, kind: 'too-large', size: entry.size ?? 0 };
  return fetchThroughCache(
    `${REDIS_KEYS.BLOCKS.SOURCE_VIEW}:blob:${entry.sha}`,
    async (): Promise<SourceViewFile> => {
      const { getBlobContent } = await import('~/server/services/blocks/forgejo.service');
      const content = await getBlobContent(slug, entry.sha, FORGEJO_SOURCE_ORG);
      const size = content.byteLength;
      if (size > SOURCE_VIEW_TEXT_MAX_BYTES) return { path, kind: 'too-large', size };
      if (isBinary(content)) return { path, kind: 'binary', size };
      return { path, kind: 'text', size, content: content.toString('utf8') };
    },
    { ttl: CacheTTL.hour }
  ).then((file) => ({ ...file, path }));
}

/** The published source of the app `slug` when `gate` lets the viewer see it, and `path` if asked. */
export async function getPublishedSourceView(args: {
  slug: string;
  path?: string | null;
  gate: ListingGate;
}): Promise<SourceView> {
  const ref = await args.gate(args.slug);
  if (!ref) throw notPublished();
  // primary: an unpublish (a moderator's takedown included) must stop serving at once.
  const publication = await readSourcePublication(ref.id, dbWrite);
  if (!publication || publication.slug !== ref.slug) throw notPublished();
  const tree = await publishedTree(publication.slug, publication.sha);
  let file: SourceViewFile | null = null;
  if (args.path) {
    const entry = Object.prototype.hasOwnProperty.call(tree, args.path)
      ? tree[args.path]
      : undefined;
    if (!entry) throw new TRPCError({ code: 'NOT_FOUND', message: SOURCE_FILE_NOT_FOUND_MESSAGE });
    file = await publishedFile(publication.slug, args.path, entry);
  }
  return {
    slug: publication.slug,
    sha: publication.sha,
    publishedAt: publication.publishedAt,
    paths: Object.keys(tree).sort(),
    file,
  };
}

type ZipTicket = { listingId: string; slug: string; sha: string };

/**
 * A single-use, one-minute ticket for the zip of the app `slug`'s published source when `gate` lets
 * the viewer see it, and the URL that redeems it.
 */
export async function createSourceZipTicket(args: {
  slug: string;
  gate: ListingGate;
}): Promise<{ url: string }> {
  const ref = await args.gate(args.slug);
  if (!ref) throw notPublished();
  // primary: as for the view.
  const publication = await readSourcePublication(ref.id, dbWrite);
  if (!publication || publication.slug !== ref.slug) throw notPublished();
  const ticket = randomBytes(24).toString('base64url');
  const value: ZipTicket = { listingId: ref.id, slug: publication.slug, sha: publication.sha };
  await redis.set(`${REDIS_KEYS.BLOCKS.SOURCE_ZIP_TICKET}:${ticket}`, JSON.stringify(value), {
    EX: SOURCE_ZIP_TICKET_TTL_SECONDS,
  });
  return { url: `/api/apps/source-zip?ticket=${ticket}` };
}

/**
 * Redeem a zip ticket: the commit to archive, or `null` for an unknown, used or expired ticket, or
 * one whose listing has since been unpublished or re-pinned.
 */
export async function redeemSourceZipTicket(ticket: string): Promise<ZipTicket | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(ticket)) return null;
  const raw = await redis.getDel(`${REDIS_KEYS.BLOCKS.SOURCE_ZIP_TICKET}:${ticket}`);
  if (!raw) return null;
  let value: ZipTicket;
  try {
    value = JSON.parse(raw) as ZipTicket;
  } catch {
    return null;
  }
  // primary: as for the view.
  const publication = await readSourcePublication(value.listingId, dbWrite);
  return publication && publication.sha === value.sha && publication.slug === value.slug
    ? value
    : null;
}

/** How long one download may take end to end, slow clients included. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
export const ZIP_EXPIRED_MESSAGE = 'This download link has expired. Try again.';

/**
 * Answer `/api/apps/source-zip?ticket=<t>`: 404 for a ticket that is unknown, used, expired or no
 * longer the published commit; otherwise the commit's archive, streamed with backpressure. Past
 * `maxBytes` the response is cut off (destroyed). A failure before anything was sent answers 503;
 * one after the headers went out can only destroy the response.
 */
export async function streamSourceZip(
  ticket: string,
  res: NextApiResponse,
  opts: { maxBytes?: number } = {}
): Promise<void> {
  const maxBytes = opts.maxBytes ?? SOURCE_MAX_TOTAL_BYTES;
  res.setHeader('Cache-Control', 'no-store');
  try {
    const redeemed = await redeemSourceZipTicket(ticket);
    if (!redeemed) {
      res.status(404).json({ error: ZIP_EXPIRED_MESSAGE });
      return;
    }
    const { getSourceRepoArchive } = await import('~/server/services/blocks/forgejo.service');
    const archive = await getSourceRepoArchive(redeemed.slug, redeemed.sha, DOWNLOAD_TIMEOUT_MS);
    if (!archive?.body) {
      res.status(404).json({ error: SOURCE_NOT_PUBLISHED_MESSAGE });
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${redeemed.slug}-${redeemed.sha.slice(0, 10)}.zip"`
    );
    res.status(200);
    let sent = 0;
    // `pipeline` reads the archive only as fast as the client takes it, so a slow download holds
    // a small buffer rather than the whole zip.
    await pipeline(
      Readable.fromWeb(archive.body as unknown as NodeWebReadableStream<Uint8Array>),
      new Transform({
        transform(chunk: Buffer, _enc, done) {
          sent += chunk.byteLength;
          if (sent > maxBytes) done(new Error('source archive over the size cap'));
          else done(null, chunk);
        },
      }),
      res
    );
  } catch (err) {
    logToAxiom({
      type: 'error',
      name: 'app-source-zip',
      message: 'zip failed',
      error: safeError(err),
    });
    if (!res.headersSent) {
      res.status(503).json({ error: 'Could not prepare the download' });
      return;
    }
    res.destroy();
  }
}

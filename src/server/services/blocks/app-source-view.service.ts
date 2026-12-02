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
import { TRPCError } from '@trpc/server';
import { CacheTTL } from '~/server/common/constants';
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

async function publishedTree(slug: string, sha: string): Promise<Record<string, string>> {
  return fetchThroughCache(
    `${REDIS_KEYS.BLOCKS.SOURCE_VIEW}:tree:${slug}:${sha}`,
    async () => {
      const { listRepoTreeAtRef } = await import('~/server/services/blocks/forgejo.service');
      return Object.fromEntries(await listRepoTreeAtRef(slug, sha, FORGEJO_SOURCE_ORG));
    },
    { ttl: CacheTTL.hour }
  );
}

async function publishedFile(slug: string, path: string, blobSha: string): Promise<SourceViewFile> {
  return fetchThroughCache(
    `${REDIS_KEYS.BLOCKS.SOURCE_VIEW}:blob:${blobSha}`,
    async (): Promise<SourceViewFile> => {
      const { getBlobContent } = await import('~/server/services/blocks/forgejo.service');
      const content = await getBlobContent(slug, blobSha, FORGEJO_SOURCE_ORG);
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
    const blobSha = Object.prototype.hasOwnProperty.call(tree, args.path)
      ? tree[args.path]
      : undefined;
    if (!blobSha)
      throw new TRPCError({ code: 'NOT_FOUND', message: SOURCE_FILE_NOT_FOUND_MESSAGE });
    file = await publishedFile(publication.slug, args.path, blobSha);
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

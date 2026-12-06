import * as z from 'zod';
import { readFpMirrorFacts } from '@civitai/db-queries/feature-page-comments';
import { env } from '~/env/server';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { logToAxiom, safeError } from '~/server/logging/client';
import { readSubscribe } from '~/server/registry-client/subscribe-read';
import { jwkThumbprint } from '~/server/registry-adapter/signing';
import {
  type KeySet,
  type RelayEntity,
  verifyOrigin,
} from '~/server/services/blocks/recipe-runs.origin-sig';
import { getCommentExcludedUserIds } from '~/server/services/comment-exclusions.service';
import { fpRowState } from '~/server/services/feature-pages/comment-state';
import {
  FP_DEMO_TEST_ONLY_PUBLIC_X,
  fpDemoStubUrl,
  isFpDemoStubEnabled,
} from '~/server/services/feature-pages/demo-stub-relay';
import {
  FEATURE_PAGES_TEXT_MAX_LENGTH,
  featurePageLiveCursorRegex,
} from '~/shared/constants/feature-pages.constants';

/**
 * Feature Pages comments read live from the data platform's connector, through its relay
 * (`GET /subscribe?schema&view&view_args`). Every list and count entity must carry the connector's
 * origin signature under a pinned key (`FEATURE_PAGES_CONN_KEYS`); any failure fails the whole answer.
 * Discovery entities are unsigned by design, so the view URNs are pinned here, never discovered.
 */

export const CONN_ISSUER = 'conn.data.civitai.com';
export const CONN_SCHEMAS = {
  comment: 'urn:schema:data.civitai.com:comment@v1',
  count: 'urn:schema:conn.data.civitai.com:comment-count@v1',
  view: 'urn:schema:conn.data.civitai.com:view@v1',
} as const;
export const CONN_VIEWS = {
  list: 'urn:conn.data.civitai.com:views/feature-comments.list',
  count: 'urn:conn.data.civitai.com:views/feature-comments.count',
} as const;
const COMMENT_URN = /^urn:conn\.data\.civitai\.com:comments\/(\d{1,10})$/;
const COUNT_URN = /^urn:conn\.data\.civitai\.com:comment-counts\/[0-9a-f]{24}$/;
const INT4_MAX = 2_147_483_647;

const TIMEOUT_MS = 3_000;
// 50 comments of 4000 chars at up to 4 bytes each is ~800 KB before JSON escaping and the JWS.
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_IN_FLIGHT = 16;
// The host caches an answer 60 s under one seq, so a fresh answer can be that old; a replayed
// older one could bring back a comment hidden since.
const MAX_AGE_MS = 10 * 60_000;
const MAX_AHEAD_MS = 2 * 60_000;

export type FpLiveReadCode = 'not_configured' | 'upstream' | 'refused';
export class FpLiveReadError extends Error {
  override name = 'FpLiveReadError';
  constructor(
    readonly code: FpLiveReadCode,
    readonly reason: string,
    /** The relay's HTTP status, when it answered. */
    readonly httpStatus?: number
  ) {
    super(`${code}: ${reason}`);
  }
}

/** The pinned keys as a `KeySet`: a kid is known only as the RFC 7638 thumbprint of a pinned `x`. */
export function pinnedKeySet(xs: readonly string[]): KeySet {
  const byKid = new Map(xs.map((x) => [jwkThumbprint(x), x]));
  return {
    keyFor: async (iss, kid) => {
      const x = iss === CONN_ISSUER ? byKid.get(kid) : undefined;
      return x ? { kty: 'OKP', crv: 'Ed25519', kid, x, use: 'sig' } : undefined;
    },
  };
}

type ConnConfig = { url: string; keys: KeySet };
function connConfig(): ConnConfig {
  // DO NOT MERGE: the preview demo reads the in-app stub relay under its test-only key.
  if (isFpDemoStubEnabled())
    return { url: fpDemoStubUrl(), keys: pinnedKeySet([FP_DEMO_TEST_ONLY_PUBLIC_X]) };
  const url = env.FEATURE_PAGES_CONN_URL;
  const xs = env.FEATURE_PAGES_CONN_KEYS;
  if (!url || !xs?.length) throw new FpLiveReadError('not_configured', 'env');
  return { url: url.replace(/\/+$/, ''), keys: pinnedKeySet(xs) };
}

let inFlight = 0;

/**
 * One view answer from the relay, in arrival order, unverified. Fails on a non-200, a stream that
 * closes before `end`, a refused frame, the byte cap, the timeout, or more than `maxEntities`.
 */
async function fetchConnView(
  config: ConnConfig,
  query: { schema: string; view?: string; viewArgs?: Record<string, unknown> },
  maxEntities: number | undefined
): Promise<RelayEntity[]> {
  if (inFlight >= MAX_IN_FLIGHT) throw new FpLiveReadError('upstream', 'busy');
  inFlight += 1;
  try {
    const params = new URLSearchParams({ schema: query.schema });
    if (query.view) params.set('view', query.view);
    if (query.viewArgs) params.set('view_args', JSON.stringify(query.viewArgs));
    let read;
    try {
      read = await readSubscribe(`${config.url}/subscribe?${params}`, {
        mode: 'view',
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_BYTES,
        wallClockMs: TIMEOUT_MS,
      });
    } catch (error) {
      const timeout = error instanceof Error && /abort|timeout/i.test(error.name);
      throw new FpLiveReadError('upstream', timeout ? 'timeout' : 'network');
    }
    if (read.kind === 'http')
      throw new FpLiveReadError('upstream', `status ${read.status}`, read.status);
    if (read.kind === 'stopped') {
      if (read.reason === 'too_large') throw new FpLiveReadError('refused', 'too_large', 200);
      throw new FpLiveReadError('upstream', 'timeout');
    }
    if (read.done === 'refused') throw new FpLiveReadError('refused', read.reason ?? 'stream', 200);
    if (read.done !== 'complete') throw new FpLiveReadError('upstream', 'truncated', 200);
    const entities = [...read.records.values()];
    if (maxEntities !== undefined && entities.length > maxEntities)
      throw new FpLiveReadError('refused', 'too_many_entities', 200);
    return entities;
  } finally {
    inFlight -= 1;
  }
}

/**
 * An entity's origin signature under the pinned keys, its schema, and its seq's age. Throws
 * `refused` on any failure.
 */
export async function verifyConnEntity(
  entity: RelayEntity,
  keys: KeySet,
  schema: string,
  now = Date.now()
) {
  const checked = await verifyOrigin(entity, keys, undefined, CONN_ISSUER);
  if (!checked.ok) throw new FpLiveReadError('refused', `signature ${checked.code}`);
  if (!Array.isArray(entity.schemas) || !entity.schemas.includes(schema))
    throw new FpLiveReadError('refused', 'schema');
  const seqMs = Number(checked.seq);
  if (!Number.isSafeInteger(seqMs) || now - seqMs > MAX_AGE_MS || seqMs - now > MAX_AHEAD_MS)
    throw new FpLiveReadError('refused', 'seq_age');
}

const commentBody = z.object({
  subject: z.string(),
  author: z.object({ h1: z.string().max(128) }),
  authorName: z.string().max(64),
  text: z.string().max(FEATURE_PAGES_TEXT_MAX_LENGTH),
  at: z.string().max(64),
});
const countBody = z.object({ subject: z.string(), count: z.number().int().nonnegative() });

export type LiveComment = {
  /** The civitai comment id (CommentV3.id). */
  id: number;
  authorName: string;
  authorH1: string;
  /** Plain text as the author wrote it: render as a text node, never as HTML. */
  text: string;
  at: string;
};

function log(
  type: 'info' | 'error',
  step: string,
  started: number,
  extra: { code?: string; reason?: string; entities?: number; dropped?: number },
  error?: unknown
) {
  logToAxiom({
    name: 'feature-pages-live-read',
    type,
    message: `feature-pages live read ${step}`,
    payload: { step, elapsedMs: Date.now() - started, ...extra },
    error: error === undefined ? undefined : safeError(error),
  });
}

async function logged<T>(step: string, run: (started: number) => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await run(started);
  } catch (error) {
    if (error instanceof FpLiveReadError)
      log('error', step, started, { code: error.code, reason: error.reason });
    else log('error', step, started, { code: 'refused', reason: 'unexpected' }, error);
    throw error instanceof FpLiveReadError ? error : new FpLiveReadError('refused', 'unexpected');
  }
}

/**
 * The comments civitai's own state still shows this viewer, in answer order: visible, by an author
 * in standing (the mirror withholds the rest), and not by a user the viewer hides, blocks or is
 * blocked by. Read from the primary so a comment hidden a moment ago is not served. A comment whose
 * mirror row is missing is dropped and logged.
 */
async function keepVisible(
  comments: LiveComment[],
  viewerId: number,
  excludedUserIds: typeof getCommentExcludedUserIds
) {
  const facts = await readFpMirrorFacts(
    kyselyWrite,
    comments.map((c) => c.id)
  );
  const topicId = facts.find((row) => row.topicId !== null)?.topicId;
  const excluded = new Set(
    topicId
      ? await excludedUserIds({
          entityType: 'featurePage',
          entityId: topicId,
          userId: viewerId,
        })
      : []
  );
  const visible = new Set(
    facts
      .filter(
        (row) => fpRowState(row) === 'visible' && row.authorInStanding && !excluded.has(row.userId)
      )
      .map((r) => r.commentId)
  );
  const missing = comments.filter((c) => !facts.some((r) => r.commentId === c.id)).length;
  return { kept: comments.filter((c) => visible.has(c.id)), missing };
}

export async function listLiveComments(
  input: {
    subject: string;
    limit: number;
    after?: string;
    viewerId: number;
  },
  // The viewer's hidden and block lists; a parameter so a test can supply them.
  excludedUserIds = getCommentExcludedUserIds
): Promise<{ items: LiveComment[]; nextCursor: string | null }> {
  return logged('list', async (started) => {
    const config = connConfig();
    const { limit } = input;
    const entities = await fetchConnView(
      config,
      {
        schema: CONN_SCHEMAS.comment,
        view: CONN_VIEWS.list,
        viewArgs: { subject: input.subject, limit, ...(input.after ? { after: input.after } : {}) },
      },
      limit
    );
    const now = Date.now();
    const comments: LiveComment[] = [];
    for (const entity of entities) {
      await verifyConnEntity(entity, config.keys, CONN_SCHEMAS.comment, now);
      const id = Number(COMMENT_URN.exec(entity.urn)?.[1]);
      if (!Number.isInteger(id) || id < 1 || id > INT4_MAX)
        throw new FpLiveReadError('refused', 'comment_urn');
      const body = commentBody.safeParse(entity.body);
      if (!body.success) throw new FpLiveReadError('refused', 'comment_body');
      if (body.data.subject !== input.subject) throw new FpLiveReadError('refused', 'subject');
      const { authorName, author, text, at } = body.data;
      comments.push({ id, authorName, authorH1: author.h1, text, at });
    }
    let filtered;
    try {
      filtered = await keepVisible(comments, input.viewerId, excludedUserIds);
    } catch (error) {
      log('error', 'list', started, { code: 'refused', reason: 'moderation_lookup' }, error);
      throw new FpLiveReadError('refused', 'moderation_lookup');
    }
    const after = (entities.at(-1)?.meta as { after?: unknown } | undefined)?.after;
    const nextCursor =
      typeof after === 'string' && featurePageLiveCursorRegex.test(after) ? after : null;
    log(filtered.missing ? 'error' : 'info', 'list', started, {
      entities: entities.length,
      dropped: comments.length - filtered.kept.length,
      ...(filtered.missing ? { reason: `no_mirror_row ${filtered.missing}` } : {}),
    });
    return { items: filtered.kept, nextCursor };
  });
}

/** The count entity for `subject`, checked. */
async function checkCountEntity(
  entities: RelayEntity[],
  keys: KeySet,
  subject: string,
  now = Date.now()
) {
  if (entities.length !== 1) throw new FpLiveReadError('refused', 'count_entities');
  const [entity] = entities;
  await verifyConnEntity(entity, keys, CONN_SCHEMAS.count, now);
  if (!COUNT_URN.test(entity.urn)) throw new FpLiveReadError('refused', 'count_urn');
  const body = countBody.safeParse(entity.body);
  if (!body.success) throw new FpLiveReadError('refused', 'count_body');
  if (body.data.subject !== subject) throw new FpLiveReadError('refused', 'subject');
  return { count: body.data.count };
}

const fetchCountView = (config: ConnConfig, subject: string) =>
  fetchConnView(
    config,
    { schema: CONN_SCHEMAS.count, view: CONN_VIEWS.count, viewArgs: { subject } },
    1
  );

/**
 * The platform's own signed count for the subject. civitai's moderation and the viewer's exclusions
 * are not applied, so it can exceed what `listLiveComments` shows this viewer.
 */
export async function countLiveComments(input: { subject: string }): Promise<{ count: number }> {
  return logged('count', async (started) => {
    const config = connConfig();
    const entities = await fetchCountView(config, input.subject);
    const result = await checkCountEntity(entities, config.keys, input.subject);
    log('info', 'count', started, { entities: 1 });
    return result;
  });
}

type DiagnosticStep = {
  ok: boolean;
  /** The relay's HTTP status; absent when it never answered (not configured, timeout, network). */
  httpStatus?: number;
  elapsedMs: number;
  code?: FpLiveReadCode;
  reason?: string;
  verified?: boolean;
  body?: unknown;
};

const rawEntity = ({ urn, schemas, rev, body, meta }: RelayEntity) => ({
  urn,
  schemas,
  rev,
  body,
  meta,
});

/**
 * The moderator diagnostic: discovery (are the pinned views listed?) then count for one subject.
 * Returns the raw discovery and count entities with their `meta`, verified or not (neither holds
 * user data); never calls the list view, so no comment text is returned unverified.
 */
export async function runLiveReadDiagnostic(subject: string): Promise<{
  verdict: 'serving' | 'not_configured' | 'failing';
  steps: { discovery: DiagnosticStep; count: DiagnosticStep };
}> {
  let config: ConnConfig;
  try {
    config = connConfig();
  } catch {
    const skipped: DiagnosticStep = { ok: false, elapsedMs: 0, code: 'not_configured' };
    return { verdict: 'not_configured', steps: { discovery: skipped, count: skipped } };
  }
  const step = async (run: () => Promise<Omit<DiagnosticStep, 'elapsedMs'>>) => {
    const started = Date.now();
    try {
      return { ...(await run()), elapsedMs: Date.now() - started };
    } catch (error) {
      const e =
        error instanceof FpLiveReadError ? error : new FpLiveReadError('refused', 'unexpected');
      return {
        ok: false,
        httpStatus: e.httpStatus,
        code: e.code,
        reason: e.reason,
        elapsedMs: Date.now() - started,
      };
    }
  };

  const discovery = await step(async () => {
    const entities = await fetchConnView(config, { schema: CONN_SCHEMAS.view }, undefined);
    const urns = entities.map((e) => e.urn);
    const listed = { list: urns.includes(CONN_VIEWS.list), count: urns.includes(CONN_VIEWS.count) };
    return {
      ok: listed.list && listed.count,
      httpStatus: 200,
      body: { listed, raw: entities.slice(0, 50).map(rawEntity) },
    };
  });

  const count = await step(async () => {
    const entities = await fetchCountView(config, subject);
    const raw = entities.map(rawEntity);
    try {
      const verified = await checkCountEntity(entities, config.keys, subject);
      return { ok: true, httpStatus: 200, verified: true, body: { ...verified, raw } };
    } catch (error) {
      if (!(error instanceof FpLiveReadError)) throw error;
      const { code, reason } = error;
      return { ok: false, httpStatus: 200, verified: false, code, reason, body: { raw } };
    }
  });

  return { verdict: count.ok ? 'serving' : 'failing', steps: { discovery, count } };
}

import { env } from '~/env/server';
import { logToAxiom } from '~/server/logging/client';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import {
  getSystemOrchestratorToken,
  isSystemOrchestratorConfigured,
} from '~/server/services/orchestrator/system-token';
import { EVIDENCE_MEDIA_TYPES } from '~/server/services/generator-evidence/evidence-meta';

export type OrchestratorConfig = { base: string; origin: string; token: () => Promise<string> };

export function orchestratorEvidenceConfig(): OrchestratorConfig {
  const endpoint = env.ORCHESTRATOR_ENDPOINT;
  if (!endpoint || !isSystemOrchestratorConfigured())
    throw new Error('The orchestrator is not configured.');
  const base = endpoint.replace(/\/+$/, '');
  return { base, origin: new URL(base).origin, token: getSystemOrchestratorToken };
}

const BLOCKED_PATH = '/v2/consumer/blobs/blocked/';
const CONTENT_PATH = '/v2/consumer/blobs/content/';
const BLOCKED_REASON_HEADER = 'x-blocked-reason';

export async function getManagerWorkflow(config: OrchestratorConfig, workflowId: string) {
  const res = await fetch(`${config.base}/v1/manager/workflows/${encodeURIComponent(workflowId)}`, {
    headers: { authorization: `Bearer ${await config.token()}`, accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`The orchestrator refused the workflow read (${res.status}).`);
  return (await res.json()) as unknown;
}

export async function listManagerWorkflows(
  config: OrchestratorConfig,
  userId: number,
  take = 50,
  cursor?: string
) {
  const query = new URLSearchParams({ userId: String(userId), take: String(take) });
  if (cursor) query.set('cursor', cursor);
  const res = await fetch(`${config.base}/v1/manager/workflows?${query}`, {
    headers: { authorization: `Bearer ${await config.token()}`, accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`The orchestrator refused the workflow listing (${res.status}).`);
  const body = (await res.json()) as { next?: string | null; items?: unknown[] };
  return { next: body.next ?? undefined, items: Array.isArray(body.items) ? body.items : [] };
}

export type BlobProbe =
  | { kind: 'content'; url: string }
  | { kind: 'blocked'; reason?: string }
  | { kind: 'gone'; status: number }
  | { kind: 'unavailable'; status: number; reason: string };

/**
 * Where a blob resolves, asked by key alone. Only a redirect to the orchestrator's own content route is
 * readable; a redirect to its blocked route is the placeholder and is never followed.
 */
export async function probeBlob(config: OrchestratorConfig, blobId: string): Promise<BlobProbe> {
  const res = await fetch(`${config.base}/v2/consumer/blobs/${encodeURIComponent(blobId)}`, {
    headers: { authorization: `Bearer ${await config.token()}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  });
  void res.body?.cancel();
  if (res.status === 404) return { kind: 'gone', status: 404 };
  const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
  if (!location) return { kind: 'unavailable', status: res.status, reason: 'no redirect' };
  const target = new URL(location, `${config.base}/`);
  const reason = res.headers.get(BLOCKED_REASON_HEADER) ?? undefined;
  if (target.origin === config.origin && target.pathname.startsWith(BLOCKED_PATH))
    return { kind: 'blocked', reason };
  if (reason) return { kind: 'blocked', reason };
  if (target.origin !== config.origin)
    return { kind: 'unavailable', status: res.status, reason: 'redirect off the orchestrator' };
  if (!target.pathname.startsWith(CONTENT_PATH))
    return { kind: 'unavailable', status: res.status, reason: 'unexpected redirect' };
  return { kind: 'content', url: target.href };
}

export type BlobContent =
  | { ok: true; body: ReadableStream<Uint8Array>; contentType: string; contentLength?: number }
  | { ok: false; reason: string; blocked?: boolean };

/**
 * The bytes behind a `probeBlob` content URL. Refuses anything that says it is withheld or is not
 * media, so a placeholder can never be taken for the original.
 */
export async function fetchBlobContent(
  config: OrchestratorConfig,
  contentUrl: string
): Promise<BlobContent> {
  const url = new URL(contentUrl);
  if (url.origin !== config.origin || !url.pathname.startsWith(CONTENT_PATH))
    return { ok: false, reason: 'not an orchestrator content URL' };
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(120_000) });
  const refuse = (reason: string, blocked = false): BlobContent => {
    void res.body?.cancel();
    return { ok: false, reason, blocked };
  };
  if (res.headers.get(BLOCKED_REASON_HEADER)) return refuse('withheld by the orchestrator', true);
  if (res.status !== 200 || !res.body) return refuse(`content read answered ${res.status}`);
  const contentType = res.headers.get('content-type')?.split(';')[0].trim() ?? '';
  if (!EVIDENCE_MEDIA_TYPES.has(contentType.toLowerCase()))
    return refuse(`not media (${contentType || 'none'})`);
  const length = Number(res.headers.get('content-length'));
  return {
    ok: true,
    body: res.body,
    contentType,
    contentLength: Number.isFinite(length) && length > 0 ? length : undefined,
  };
}

/** Restarts a blob's lifetime at the orchestrator. A blob route only: no workflow is read or touched. */
/** Every failure is logged (blob id and status only; 0 means no response), since nothing else records it. */
export async function refreshBlob(config: OrchestratorConfig, blobId: string) {
  let status = 0;
  try {
    const res = await fetch(
      `${config.base}/v2/consumer/blobs/${encodeURIComponent(blobId)}/refresh`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${await config.token()}` },
        signal: AbortSignal.timeout(20_000),
      }
    );
    void res.body?.cancel();
    if (res.ok) return true;
    status = res.status;
  } catch {}
  logToAxiom({
    type: 'error',
    name: 'generator-evidence-refresh-failed',
    message: 'the orchestrator did not refresh a withheld blob',
    blobId,
    status,
  });
  return false;
}

export type ManagerBlob = { bytes?: number; contentType?: string; blockedReason?: string };

/** A blob's stored metadata, by key: its size, type and any screening reason. Never its bytes. */
export async function describeManagerBlob(
  config: OrchestratorConfig,
  blobId: string
): Promise<ManagerBlob | null> {
  const res = await fetch(`${config.base}/v1/manager/blobs/${encodeURIComponent(blobId)}`, {
    headers: { authorization: `Bearer ${await config.token()}`, accept: 'application/json' },
    signal: fetchTimeoutSignal(20_000),
  });
  if (!res.ok) {
    void res.body?.cancel();
    if (res.status === 404) return null;
    throw new Error(`The orchestrator refused the blob read (${res.status}).`);
  }
  const body = (await res.json()) as { metadata?: Record<string, unknown> } | null;
  const metadata = new Map(
    Object.entries(body?.metadata ?? {}).map(([key, value]) => [key.toLowerCase(), value])
  );
  const text = (key: string) => {
    const value = metadata.get(key);
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  const bytes = Number(text('content-length'));
  return {
    bytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined,
    contentType: text('content-type')?.split(';')[0].trim().toLowerCase(),
    blockedReason: text('blocked-reason'),
  };
}

export type ManagerBlobCopy =
  | { ok: true; bytes: number; sha256: string; contentType: string; blockedReason?: string }
  | { ok: false; gone?: boolean; reason: string };

const COPY_REFUSALS: Record<number, string> = {
  400: 'the orchestrator refused the copy destination',
  404: 'not found at the orchestrator',
  409: 'the orchestrator holds a different size than it described',
  502: 'the evidence store refused the copy',
};

/**
 * Has the orchestrator upload a blob's original bytes, withheld or not, to `destination.url`. The url
 * is a credential: it is sent here and nowhere else, and no refusal echoes it or the orchestrator's
 * own message.
 */
export async function copyManagerBlob(
  config: OrchestratorConfig,
  blobId: string,
  destination: { url: string; bytes: number }
): Promise<ManagerBlobCopy> {
  let res: Response;
  try {
    res = await fetch(`${config.base}/v1/manager/blobs/${encodeURIComponent(blobId)}/copies`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await config.token()}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ url: destination.url, bytes: destination.bytes }),
      // The orchestrator streams up to the evidence size limit before it answers.
      signal: fetchTimeoutSignal(15 * 60_000),
    });
  } catch (e) {
    return { ok: false, reason: `the copy request did not complete (${(e as Error).name})` };
  }
  if (res.status !== 201) {
    void res.body?.cancel();
    // The destination is this app's own store, so a refused host is a configuration fault.
    if (res.status === 400)
      logToAxiom({
        type: 'error',
        name: 'generator-evidence-copy-destination-refused',
        message: 'the orchestrator refused the evidence store as a copy destination',
        blobId,
      });
    return {
      ok: false,
      gone: res.status === 404,
      reason: COPY_REFUSALS[res.status] ?? `the orchestrator answered ${res.status}`,
    };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const bytes = body?.bytes;
  const sha256 = body?.sha256;
  const contentType = body?.contentType;
  if (
    typeof bytes !== 'number' ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(sha256) ||
    typeof contentType !== 'string'
  )
    return { ok: false, reason: 'the orchestrator did not say what it copied' };
  return {
    ok: true,
    bytes,
    sha256: sha256.toLowerCase(),
    contentType: contentType.split(';')[0].trim().toLowerCase(),
    ...(typeof body?.blockedReason === 'string' &&
      body.blockedReason && { blockedReason: body.blockedReason }),
  };
}

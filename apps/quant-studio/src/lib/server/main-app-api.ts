import { mainAppServerOrigin } from './main-app';
import type { VersionResponse } from '$lib/quant-core';

const TIMEOUT_MS = 10_000;

// Calls to the main app's public API as the user, with their orchestrator token (a user API key).
async function call(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${mainAppServerOrigin()}${path}`, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** The version as the main app shows it to this user, or null when it can't be seen. */
export async function readVersion(
  token: string,
  modelVersionId: number
): Promise<VersionResponse | null> {
  const res = await call(token, `/api/v1/model-versions/${modelVersionId}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`model-version read answered HTTP ${res.status}`);
  return (await res.json()) as VersionResponse;
}

/**
 * The precision of the file's weights, as the model page's Quantize button reads it, or null when they
 * name none. A 422 throws: the main app also answers it when the file host fails for a moment.
 */
export async function readPrecision(token: string, fileId: number): Promise<string | null> {
  const res = await call(token, `/api/v1/model-files/${fileId}/tensor-metadata?summaryOnly=true`);
  if (res.status === 400) return null;
  if (!res.ok) throw new Error(`tensor-metadata read answered HTTP ${res.status}`);
  return ((await res.json()) as { precision?: string | null }).precision ?? null;
}

async function permission(
  token: string,
  userId: number,
  modelVersionId: number,
  permission: 'Quantize' | 'Download'
): Promise<Response> {
  const query = new URLSearchParams({
    entityIds: String(modelVersionId),
    userId: String(userId),
    permission,
  });
  return call(token, `/api/v1/permissions/check?${query}`);
}

/**
 * Whether the main app lets this user quantize this version. Shown before a submit so a refusal
 * reads well. A main app that doesn't answer `Quantize` yet
 * (HTTP 400) is asked for `Download`, the rule `Quantize` builds on.
 */
export async function mayQuantize(token: string, userId: number, modelVersionId: number) {
  let res = await permission(token, userId, modelVersionId, 'Quantize');
  if (res.status === 400) res = await permission(token, userId, modelVersionId, 'Download');
  return granted(res, modelVersionId);
}

/** Whether the main app lets this user download this version's files. */
export async function mayDownload(token: string, userId: number, modelVersionId: number) {
  return granted(await permission(token, userId, modelVersionId, 'Download'), modelVersionId);
}

async function granted(res: Response, modelVersionId: number): Promise<boolean> {
  if (!res.ok) throw new Error(`permission check answered HTTP ${res.status}`);
  const body = (await res.json()) as Record<string, boolean>;
  return body[String(modelVersionId)] === true;
}

export type ShareResult = { ok: true; id: number } | { ok: false; status: number; error: string };

/** Lists a quant on its model page. The main app reads everything from the workflow itself. */
export async function shareQuant(token: string, workflowId: string): Promise<ShareResult> {
  const res = await call(token, '/api/v1/quants/share', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflowId }),
  });
  const body = (await res.json().catch(() => null)) as {
    id?: number;
    error?: string;
    message?: string;
  } | null;
  if (res.ok && typeof body?.id === 'number') return { ok: true, id: body.id };
  // The main app's service refusals (a TRPCError through handleEndpointError) carry only `message`.
  const refusal = body?.error ?? body?.message;
  if (res.status === 404 && !refusal)
    return { ok: false, status: 404, error: "Sharing isn't available yet." };
  return {
    ok: false,
    status: res.status,
    error: refusal ?? 'Sharing failed. Try again later.',
  };
}

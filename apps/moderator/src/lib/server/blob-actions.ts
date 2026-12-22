import type { OrchestratorNsfwLevel } from '@civitai/shared/orchestrator-nsfw-level';
import { RELEASE_BODY, rerateBody, reviewBody, type ReviewVerdict } from '$lib/blob-actions';
import type { ManagerFetch } from './user-workflows.service';

export type BlobWriteResult = { ok: true } | { ok: false; status: number; error: string };

const WRITE_TIMEOUT_MS = 15_000;

async function write(
  fetchManager: ManagerFetch,
  path: string,
  method: 'PATCH' | 'PUT',
  body: unknown
): Promise<BlobWriteResult> {
  const res = await fetchManager(path, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
  });
  void res.body?.cancel();
  if (res.ok) return { ok: true };
  return {
    ok: false,
    status: res.status,
    error:
      res.status === 404
        ? 'The orchestrator has no such output.'
        : `The orchestrator refused the change (${res.status}).`,
  };
}

/** Clear the inherited NSFW ceiling that blocks this blob. */
export const releaseBlobCeiling = (blobId: string, fetchManager: ManagerFetch) =>
  write(fetchManager, `/v1/manager/blobs/${encodeURIComponent(blobId)}`, 'PATCH', RELEASE_BODY);

/** Record a moderator's verdict on this blob. */
export const reviewBlob = (blobId: string, verdict: ReviewVerdict, fetchManager: ManagerFetch) =>
  write(
    fetchManager,
    `/v1/manager/blobs/${encodeURIComponent(blobId)}/review`,
    'PUT',
    reviewBody(verdict)
  );

/** Set this blob's rating, recorded as the moderator's. */
export const rerateBlob = (
  blobId: string,
  nsfwLevel: OrchestratorNsfwLevel,
  fetchManager: ManagerFetch
) =>
  write(
    fetchManager,
    `/v1/manager/blobs/${encodeURIComponent(blobId)}/nsfw-level`,
    'PUT',
    rerateBody(nsfwLevel)
  );

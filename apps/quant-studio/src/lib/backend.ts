// The one way flow code reaches the Studio server. Standalone it is the browser's fetch; inside the
// web component it is the host's `studioServer`, which forwards to the same routes as the user.
import type { QuantNotice } from '@civitai/shared/quant-license';
import type { QuantRow, QuantSource } from './quant-core';

export type SourceAnswer =
  | { ok: true; source: QuantSource }
  | {
      ok: false;
      reason: 'not-found' | 'not-quantizable' | 'not-allowed' | 'no-license' | 'not-available';
    };

export type StudioFetch = (path: string, init?: RequestInit) => Promise<Response>;

export interface QuantBackend {
  source(modelVersionId: number): Promise<SourceAnswer>;
  quote(modelVersionId: number, format: string): Promise<number | null>;
  submit(modelVersionId: number, format: string): Promise<QuantRow>;
  list(): Promise<QuantRow[]>;
  get(workflowId: string): Promise<QuantRow>;
  download(workflowId: string): Promise<{ url: string; notice: QuantNotice | null }>;
  share(workflowId: string): Promise<{ id: number }>;
}

/** A refusal from the Studio server, carrying its user-facing message. */
export class StudioError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function read<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok)
    throw new StudioError(body?.message ?? `Request failed (HTTP ${res.status}).`, res.status);
  return body as T;
}

const post = (body?: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

export function createBackend(studioFetch: StudioFetch): QuantBackend {
  const id = encodeURIComponent;
  return {
    source: async (modelVersionId) =>
      read(await studioFetch(`/api/source?modelVersionId=${modelVersionId}`)),
    quote: async (modelVersionId, format) =>
      (
        await read<{ total: number | null }>(
          await studioFetch(`/api/quote?modelVersionId=${modelVersionId}&format=${id(format)}`)
        )
      ).total,
    submit: async (modelVersionId, format) =>
      read(await studioFetch('/api/quants', post({ modelVersionId, format }))),
    list: async () => read(await studioFetch('/api/quants')),
    get: async (workflowId) => read(await studioFetch(`/api/quants/${id(workflowId)}`)),
    download: async (workflowId) =>
      read(await studioFetch(`/api/quants/${id(workflowId)}/download`, post())),
    share: async (workflowId) =>
      read(await studioFetch(`/api/quants/${id(workflowId)}/share`, post())),
  };
}

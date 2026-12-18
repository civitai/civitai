import { error as kitError } from '@sveltejs/kit';
import {
  createCivitaiClient,
  getWorkflow,
  queryWorkflows,
  refreshBlob,
  submitWorkflow,
  type BuzzClientAccount,
  type ModelQuantizationFormat,
  type WorkflowCallback,
} from '@civitai/orchestration-client';
import { env } from '$env/dynamic/private';
import {
  QUANT_TAG,
  quantStep,
  quantWorkflowBody,
  workflowToQuant,
  type QuantRow,
  type QuantSource,
} from '$lib/quant-core';

// Yellow first, then Blue. Green is not offered: a mature source can't be paid in Green.
const CURRENCIES: BuzzClientAccount[] = ['yellow', 'blue'];
/** Days of history My quants pulls: the orchestrator's workflow retention. */
const RETENTION_DAYS = 30;
const PAGE_SIZE = 100;
// A bound on one list read; far above what one user makes in the retention window.
const MAX_PAGES = 10;

function client(token: string) {
  return createCivitaiClient({
    baseUrl: env.ORCHESTRATOR_ENDPOINT,
    env: env.ORCHESTRATOR_MODE === 'dev' ? 'dev' : 'prod',
    auth: token,
  });
}

/** The orchestrator's refusal as one user-facing line. */
export function describeError(error: unknown, status?: number): string {
  if (typeof error === 'string' && error && !/^\s*</.test(error)) return error;
  const e = error as
    | { detail?: string; title?: string; errors?: Record<string, string[] | string> }
    | undefined;
  const fields = e?.errors
    ? Object.values(e.errors)
        .flatMap((v) => (Array.isArray(v) ? v : [v]))
        .join(' ')
    : '';
  return (
    e?.detail ||
    fields ||
    e?.title ||
    (status ? `The orchestrator answered HTTP ${status}.` : 'No answer from the orchestrator.')
  );
}

export class OrchestratorError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

/** The total Buzz one quant of `source` in `format` would cost, or null when it is unpriced. */
export async function quoteQuant(
  token: string,
  source: QuantSource,
  format: ModelQuantizationFormat
): Promise<number | null> {
  const { data, error, response } = await submitWorkflow({
    client: client(token),
    body: { steps: [quantStep(source, format)], currencies: CURRENCIES },
    query: { whatif: true },
  });
  if (!data) throw new OrchestratorError(describeError(error, response?.status), response?.status);
  return data.cost?.total ?? null;
}

/**
 * Step events to the user's `orchestrator:workflow-update` signal, as the main app's
 * `getWorkflowCallbacks` sends them, so the model page and header hear a quant move. None without
 * SIGNALS_ENDPOINT: the main app then refetches on its own.
 */
export function quantCallbacks(userId: number): WorkflowCallback[] | undefined {
  const endpoint = env.SIGNALS_ENDPOINT;
  if (!endpoint) return undefined;
  return [
    {
      url: `${endpoint.replace(/\/+$/, '')}/users/${userId}/signals/orchestrator:workflow-update`,
      type: ['step:*'],
    },
  ];
}

export async function submitQuant(
  token: string,
  userId: number,
  source: QuantSource,
  format: ModelQuantizationFormat
): Promise<QuantRow> {
  const { data, error, response } = await submitWorkflow({
    client: client(token),
    body: {
      ...quantWorkflowBody(source, format),
      currencies: CURRENCIES,
      callbacks: quantCallbacks(userId),
    },
  });
  const row = data && workflowToQuant(data);
  if (!row) throw new OrchestratorError(describeError(error, response?.status), response?.status);
  return row;
}

export async function listQuants(token: string): Promise<QuantRow[]> {
  const fromDate = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const rows: QuantRow[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error, response } = await queryWorkflows({
      client: client(token),
      query: { tags: [QUANT_TAG], take: PAGE_SIZE, fromDate, hideMatureContent: false, cursor },
    });
    if (!data)
      throw new OrchestratorError(describeError(error, response?.status), response?.status);
    const items = data.items ?? [];
    for (const item of items) {
      const row = workflowToQuant(item);
      if (row) rows.push(row);
    }
    if (!data.next || items.length < PAGE_SIZE) break;
    cursor = data.next;
  }
  return rows;
}

/** One of the caller's quants; null when the orchestrator has no such workflow for this token. */
export async function getQuant(token: string, workflowId: string): Promise<QuantRow | null> {
  const { data, response } = await getWorkflow({
    client: client(token),
    path: { workflowId },
    query: { hideMatureContent: false },
  });
  if (!data) {
    if (response?.status === 404) return null;
    throw new OrchestratorError('Could not read this quant.', response?.status);
  }
  return workflowToQuant(data);
}

/** One of the caller's quants, or the HTTP error a route should answer with. */
export async function requireQuant(token: string, workflowId: string): Promise<QuantRow> {
  let row: QuantRow | null;
  try {
    row = await getQuant(token, workflowId);
  } catch (err) {
    if (err instanceof OrchestratorError) kitError(502, `${err.message} Try again in a minute.`);
    throw err;
  }
  if (!row) kitError(404, 'Quant not found.');
  return row;
}

/** A fresh signed URL for a ready quant's file, from the blob refresh route, which also renews the
 *  file's lifetime. Null only when the orchestrator no longer has the file. */
export async function quantDownloadUrl(token: string, blobId: string): Promise<string | null> {
  const { data, error, response } = await refreshBlob({ client: client(token), path: { blobId } });
  if (data?.url) return data.url;
  if (response?.status === 404) return null;
  throw new OrchestratorError(describeError(error, response?.status), response?.status);
}

import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { onWorkflowSignal } from '~/components/Orchestrator/workflowHooks';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

/** Quant Studio's `QuantRow` (apps/quant-studio/src/lib/quant-core.ts), as its API answers. */
export type MyQuant = {
  workflowId: string;
  createdAt: string;
  state: 'running' | 'ready' | 'expired' | 'blocked' | 'failed';
  format: string;
  /** 0..1 while running, when the orchestrator has an estimate. */
  progress: number | null;
  modelVersionId: number | null;
  modelId: number | null;
  modelName: string;
  versionName: string;
  charged: number | null;
  refunded: number | null;
};

/** The formats the window offers, in order. int8 is ticked by default. */
export const WINDOW_FORMATS = [
  {
    format: 'int8_convrot',
    badge: 'Most GPUs',
    advice:
      'Works on most GPUs. About half the size for newer models. Older models like SD 1.5 shrink much less. Quality stays close to the original.',
  },
  { format: 'fp8', advice: 'For RTX 40 series and newer.' },
  { format: 'nvfp4', advice: 'For RTX 50 series. The smallest format these cards run quickly.' },
  { format: 'int4', advice: 'For low VRAM. Smallest file, with some quality loss.' },
] as const;

/** The orchestrator lists a user's workflows for this long, so a ready quant stays downloadable. */
export const QUANT_KEEP_DAYS = 30;

const MY_QUANTS_KEY = ['quant-studio', 'my-quants'];
const RUNNING_REFETCH_MS = 30_000;
const QUOTE_STALE_MS = 30 * 60 * 1000;

/** One of Quant Studio's routes, through this app's forward (`/api/quant-studio/studio/*`). */
async function studio<T>(path: string, init?: { method: 'POST'; body: unknown }): Promise<T> {
  const response = await fetch(`/api/quant-studio/studio/${path}`, {
    method: init?.method ?? 'GET',
    headers: init ? { 'Content-Type': 'application/json' } : undefined,
    body: init ? JSON.stringify(init.body) : undefined,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok)
    throw Object.assign(
      new Error(
        (body as { message?: string } | null)?.message ??
          `Quant Studio answered HTTP ${response.status}.`
      ),
      { status: response.status }
    );
  return body as T;
}

export const quantExpiresAt = (quant: Pick<MyQuant, 'createdAt'>) =>
  new Date(new Date(quant.createdAt).getTime() + QUANT_KEEP_DAYS * 24 * 60 * 60 * 1000);

/**
 * The viewer's recent quants across every model. Refetches on a timer while one is running, and at
 * once when the orchestrator signals one of them moved.
 */
export function useMyQuants() {
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const enabled = !!features.quantStudio && !!currentUser;
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: MY_QUANTS_KEY,
    queryFn: () => studio<MyQuant[]>('quants'),
    enabled,
    staleTime: 30_000,
    refetchInterval: (query) =>
      query.state.data?.some((q) => q.state === 'running') ? RUNNING_REFETCH_MS : false,
  });

  useEffect(() => {
    if (!enabled) return;
    return onWorkflowSignal(({ workflowId }) => {
      const known = queryClient.getQueryData<MyQuant[]>(MY_QUANTS_KEY);
      if (known?.some((q) => q.workflowId === workflowId))
        void queryClient.invalidateQueries({ queryKey: MY_QUANTS_KEY });
    });
  }, [enabled, queryClient]);

  return { quants: enabled ? data ?? [] : [] };
}

type QuoteOptions = { fresh?: boolean; formats?: string[] };

/**
 * The orchestrator's price for each format of this version (a whatif submit, nothing charged).
 * `fresh` refetches on mount, for a surface where the user confirms the amount; `formats` limits it
 * to the formats that surface prices.
 */
export function useQuantQuotes(
  versionId: number,
  { fresh = false, formats = WINDOW_FORMATS.map((f) => f.format) }: QuoteOptions = {}
) {
  return useQueries({
    queries: formats.map((format) => ({
      queryKey: ['quant-studio', 'quote', versionId, format],
      queryFn: () =>
        studio<{ total: number | null }>(
          `quote?${new URLSearchParams({ modelVersionId: String(versionId), format })}`
        ).then((r) => r.total),
      staleTime: fresh ? 0 : QUOTE_STALE_MS,
      retry: false,
    })),
  });
}

/**
 * Paid submits in flight or with no clear answer, by version and format. Module scope, so closing the
 * window or the tracker mid-submit and reopening it can't offer the same paid submit again.
 */
const submitHolds = new Map<string, number>();
const SUBMIT_HOLD_MS = 15 * 60 * 1000;
const holdKey = (versionId: number, format: string) => `${versionId}:${format}`;
export const isSubmitHeld = (versionId: number, format: string) =>
  Date.now() - (submitHolds.get(holdKey(versionId, format)) ?? -Infinity) < SUBMIT_HOLD_MS;

/** A failed submit with no answer, or a 5xx, may still have started a paid workflow. */
export const mayHaveCharged = (e: Error & { status?: number }) => !e.status || e.status >= 500;

/**
 * Starts one quant per format. Each one is its own paid workflow, so some can start and some not.
 * `unconfirmed`: a submit failed with no answer from the Studio, or a 5xx, so it may have started
 * and been charged; the caller must not offer the same submit again until the list has refetched.
 */
export async function submitQuants(versionId: number, formats: string[]) {
  const at = Date.now();
  for (const format of formats) submitHolds.set(holdKey(versionId, format), at);
  const results = await Promise.allSettled(
    formats.map((format) =>
      studio<MyQuant>('quants', { method: 'POST', body: { modelVersionId: versionId, format } })
    )
  );
  // Released only when the answer is clear: it started (and is now in the list) or it was refused.
  results.forEach((r, i) => {
    if (r.status === 'fulfilled' || !mayHaveCharged(r.reason as Error & { status?: number }))
      submitHolds.delete(holdKey(versionId, formats[i]));
  });
  const started = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const failed = results.flatMap((r) =>
    r.status === 'rejected' ? [r.reason as Error & { status?: number }] : []
  );
  const unconfirmed = failed.some(mayHaveCharged);
  return { started, failed, unconfirmed };
}

export function useStartQuants(versionId: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (formats: string[]) => submitQuants(versionId, formats),
    onSuccess: ({ started }) => {
      queryClient.setQueryData<MyQuant[]>(MY_QUANTS_KEY, (old) => [...started, ...(old ?? [])]);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: MY_QUANTS_KEY }),
  });
}

/** Sends the browser to a fresh signed URL for a ready quant's file. */
export async function downloadQuant(workflowId: string) {
  const { url } = await studio<{ url: string }>(
    `quants/${encodeURIComponent(workflowId)}/download`,
    { method: 'POST', body: {} }
  );
  window.location.assign(url);
}

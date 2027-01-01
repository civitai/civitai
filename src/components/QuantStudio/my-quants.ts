import { quantFormatsFor } from '@civitai/shared/quant-formats';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { create } from 'zustand';
import { openDialog } from '~/components/Dialog/openDialog';
import { onWorkflowSignal } from '~/components/Orchestrator/workflowHooks';
import { registerSignalGroup } from '~/components/Signals/signals-registry.store';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

/** Quant Studio's `QuantRow` (apps/quant-studio/src/lib/quant-core.ts), as its API answers. */
export type MyQuant = {
  workflowId: string;
  createdAt: string;
  state: 'running' | 'ready' | 'expired' | 'blocked' | 'failed';
  format: string;
  /** Running but not yet picked up by a worker. Optional: absent from a Studio deployed before it. */
  queued?: boolean;
  /** Failed because no worker started it in time. Optional: absent from a Studio deployed before it. */
  timedOut?: boolean;
  /** 0..1 while processing, when the orchestrator has an estimate. */
  progress: number | null;
  modelVersionId: number | null;
  modelId: number | null;
  modelName: string;
  versionName: string;
  charged: number | null;
  refunded: number | null;
};

/** Every format the window can offer, in order. The first one offered is picked by default. */
const WINDOW_FORMATS = [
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

export const windowFormats = (baseModel: string) => {
  const offered = quantFormatsFor(baseModel);
  return WINDOW_FORMATS.filter((f) => offered.includes(f.format));
};

/** Quant Studio lists a user's quants for this long (`RETENTION_DAYS` in its orchestrator.ts). */
export const QUANT_KEEP_DAYS = 30;

const MY_QUANTS_KEY = ['quant-studio', 'my-quants'];
const RUNNING_REFETCH_MS = 30_000;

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
 * The viewer's recent quants across every model. While one runs, refetches every 30 s and at once on a
 * workflow signal.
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
    staleTime: 5 * 60_000,
    // Mounted in the header on every page: retries would multiply the load of an outage.
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.some((q) => q.state === 'running') ? RUNNING_REFETCH_MS : false,
  });
  // Workflow signals only arrive once the generation group is connected. Registration lasts for the
  // tab, as the generator's does: the registry has no unregister, so one consumer can't drop another's.
  if (enabled && data?.some((q) => q.state === 'running')) registerSignalGroup('generation');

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

/**
 * The orchestrator's live price per format (a whatif submit, nothing charged), fetched fresh on mount:
 * it is the amount the user confirms.
 */
export function useQuantQuotes(versionId: number, formats: string[]) {
  return useQueries({
    queries: formats.map((format) => ({
      queryKey: ['quant-studio', 'quote', versionId, format],
      queryFn: () =>
        studio<{ total: number | null }>(
          `quote?${new URLSearchParams({ modelVersionId: String(versionId), format })}`
        ).then((r) => r.total),
      staleTime: 0,
      retry: false,
    })),
  });
}

/**
 * Whether a failed quote is an answer about this user or model, which asking again won't change. Not
 * every 4xx: the Studio answers 424 when it couldn't read the model and 422 for any orchestrator error.
 */
export const isRefusal = (e: Error & { status?: number }) =>
  [400, 401, 403, 404].includes(e.status ?? 0);

/** Paid submits in flight or with no clear answer, by version and format. Module scope: survives the window closing, not a reload. */
const useSubmitHolds = create<{ holds: Record<string, number> }>(() => ({ holds: {} }));
const SUBMIT_HOLD_MS = 15 * 60 * 1000;
const holdKey = (versionId: number, format: string) => `${versionId}:${format}`;
const heldIn = (holds: Record<string, number>, versionId: number, format: string) =>
  Date.now() - (holds[holdKey(versionId, format)] ?? -Infinity) < SUBMIT_HOLD_MS;
export const isSubmitHeld = (versionId: number, format: string) =>
  heldIn(useSubmitHolds.getState().holds, versionId, format);
/** `isSubmitHeld`, re-rendering the caller when a hold starts or ends. */
export function useIsSubmitHeld() {
  const holds = useSubmitHolds((s) => s.holds);
  return (versionId: number, format: string) => heldIn(holds, versionId, format);
}
const updateHolds = (update: (holds: Record<string, number>) => void) =>
  useSubmitHolds.setState(({ holds }) => {
    const next = { ...holds };
    update(next);
    return { holds: next };
  });

/** A failed submit with no answer, or a 5xx, may still have started a paid workflow. */
export const mayHaveCharged = (e: Error & { status?: number }) => !e.status || e.status >= 500;

/** Starts one quant per format. Each is its own paid workflow, so some can start and some not. */
export async function submitQuants(versionId: number, formats: string[]) {
  const at = Date.now();
  updateHolds((holds) => {
    for (const format of formats) holds[holdKey(versionId, format)] = at;
  });
  const results = await Promise.allSettled(
    formats.map((format) =>
      studio<MyQuant>('quants', { method: 'POST', body: { modelVersionId: versionId, format } })
    )
  );
  updateHolds((holds) =>
    results.forEach((r, i) => {
      if (r.status === 'fulfilled' || !mayHaveCharged(r.reason as Error & { status?: number }))
        delete holds[holdKey(versionId, formats[i])];
    })
  );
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

export async function downloadQuant(workflowId: string) {
  const { url, baseModel } = await studio<{ url: string; baseModel?: string | null }>(
    `quants/${encodeURIComponent(workflowId)}/download`,
    { method: 'POST', body: {} }
  );
  window.location.assign(url);
  openDialog(() => import('~/components/QuantStudio/QuantLicenseModal'), {
    baseModel: baseModel ?? null,
  });
}

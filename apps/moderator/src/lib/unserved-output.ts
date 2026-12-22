import type { UnservedState } from '$lib/server/user-workflows.service';

/** What a tile says for an output that has no bytes and no blocked reason, by its step's state. */
export const UNSERVED_OUTPUT_COPY: Record<
  UnservedState | 'unknown',
  { badge: string; detail: string }
> = {
  generating: { badge: 'Generating', detail: 'Still being generated.' },
  failed: { badge: 'Failed', detail: 'The step failed before producing it.' },
  canceled: { badge: 'Canceled', detail: 'The request was canceled.' },
  expired: { badge: 'Expired', detail: 'The orchestrator no longer serves it.' },
  unknown: { badge: 'Not served', detail: 'Expired, or the orchestrator gave no reason.' },
};

export const unservedCopy = (state: UnservedState | null) =>
  UNSERVED_OUTPUT_COPY[state ?? 'unknown'];

// Plain, client-safe rules shared by the Studio server, the shell and the web component.
import type { ModelQuantizationFormat } from '@civitai/orchestration-client';

export const QUANT_TAG = 'quant-studio';
export const versionTag = (modelVersionId: number) => `mv:${modelVersionId}`;

export interface FormatInfo {
  format: ModelQuantizationFormat;
  note: string;
  /** Output size as a share of the source, for the size estimate shown before a run. */
  sizeRatio: number;
}

// Every value of the orchestrator's ModelQuantizationFormat, in the order the grid shows them.
export const FORMATS: FormatInfo[] = [
  { format: 'int8_convrot', note: 'Best quality per GB', sizeRatio: 0.53 },
  { format: 'fp8', note: 'RTX 40 and newer', sizeRatio: 0.51 },
  { format: 'mxfp8', note: 'RTX 50 / Blackwell', sizeRatio: 0.53 },
  { format: 'nvfp4', note: 'RTX 50 / Blackwell, smallest fast', sizeRatio: 0.29 },
  { format: 'int6', note: 'Near-int8 quality', sizeRatio: 0.45 },
  { format: 'int5', note: 'Balanced', sizeRatio: 0.39 },
  { format: 'int4', note: 'Low VRAM', sizeRatio: 0.33 },
  { format: 'int3', note: 'Smallest, visible quality loss', sizeRatio: 0.28 },
];

export const formatLabel = (format: string) => (format === 'int8_convrot' ? 'int8' : format);

export function isFormat(value: unknown): value is ModelQuantizationFormat {
  return FORMATS.some((f) => f.format === value);
}

export function estimatedSizeKB(sourceSizeKB: number, format: ModelQuantizationFormat): number {
  const ratio = FORMATS.find((f) => f.format === format)?.sizeRatio ?? 1;
  return Math.round(sourceSizeKB * ratio);
}

export function formatSize(kb: number): string {
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(2)} GB`;
  return `${Math.round(kb / 1024)} MB`;
}

/** The main app's public model-version response, the parts the Studio reads. */
export interface VersionResponse {
  id: number;
  name: string;
  modelId: number;
  air?: string;
  baseModel?: string;
  model: { name: string; type: string };
  files: Array<{
    id: number;
    sizeKB: number;
    primary?: boolean;
    metadata?: { format?: string };
  }>;
}

export interface QuantSource {
  modelVersionId: number;
  modelId: number;
  modelName: string;
  versionName: string;
  modelType: string;
  baseModel: string | null;
  air: string;
  fileId: number;
  sizeKB: number;
}

export const FULL_PRECISION: ReadonlySet<string> = new Set(['fp32', 'fp16', 'bf16']);
const QUANTIZABLE_TYPES = new Set(['Checkpoint']);

/**
 * The version as a quant source, or why it can't be one. Its precision is a separate read
 * (`readPrecision`): `metadata.fp` is a label the uploader can edit or leave out.
 */
export function toQuantSource(
  version: VersionResponse
): { ok: true; source: QuantSource } | { ok: false; reason: 'not-quantizable' } {
  // The submit names only the version, so the check must be about the file the orchestrator takes.
  const primary = version.files.find((f) => f.primary);
  if (
    !primary ||
    !version.air ||
    !QUANTIZABLE_TYPES.has(version.model.type) ||
    primary.metadata?.format !== 'SafeTensor'
  )
    return { ok: false, reason: 'not-quantizable' };
  return {
    ok: true,
    source: {
      modelVersionId: version.id,
      modelId: version.modelId,
      modelName: version.model.name,
      versionName: version.name,
      modelType: version.model.type,
      baseModel: version.baseModel ?? null,
      air: version.air,
      fileId: primary.id,
      sizeKB: primary.sizeKB,
    },
  };
}

/** What the Studio writes on a quant workflow, so My quants renders without reading the main app. */
export interface QuantMetadata {
  modelVersionId: number;
  modelId: number;
  modelName: string;
  versionName: string;
  sourceSizeKB: number;
}

export function quantStep(source: QuantSource, format: ModelQuantizationFormat) {
  return { $type: 'modelQuantization' as const, input: { model: source.air, format } };
}

export function quantWorkflowBody(source: QuantSource, format: ModelQuantizationFormat) {
  const metadata: QuantMetadata = {
    modelVersionId: source.modelVersionId,
    modelId: source.modelId,
    modelName: source.modelName,
    versionName: source.versionName,
    sourceSizeKB: source.sizeKB,
  };
  return {
    steps: [quantStep(source, format)],
    tags: [QUANT_TAG, versionTag(source.modelVersionId)],
    metadata: metadata as unknown as Record<string, unknown>,
  };
}

export type QuantState = 'running' | 'ready' | 'expired' | 'blocked' | 'failed';

export interface QuantRow {
  workflowId: string;
  createdAt: string;
  state: QuantState;
  format: string;
  /** Running but not yet picked up by a worker (unassigned, preparing or scheduled). */
  queued: boolean;
  /** Failed because no worker started it before the orchestrator's time limit. */
  timedOut: boolean;
  /** 0..1 while processing, when the orchestrator has an estimate. */
  progress: number | null;
  modelVersionId: number | null;
  modelId: number | null;
  modelName: string;
  versionName: string;
  estimatedSizeKB: number | null;
  /** The finished file's real size, when the orchestrator reports it. */
  sizeKB: number | null;
  blobId: string | null;
  /** Buzz the workflow was charged, from its own transactions; null before it is billed. */
  charged: number | null;
  /** Buzz the orchestrator credited back (a refund); null when nothing was credited. */
  refunded: number | null;
}

interface RawWorkflow {
  id?: string | null;
  createdAt?: string;
  status?: string;
  metadata?: Record<string, unknown> | null;
  steps?: Array<Record<string, unknown>> | null;
  transactions?: {
    list?: Array<{ type?: string; amount?: number; accountType?: string }> | null;
  } | null;
}

/** Buzz charged, and credited back per account up to what that account was charged, as the main
 *  app's getRefundSummary reads it. */
function billing(workflow: RawWorkflow): { charged: number; refunded: number } {
  const debits = new Map<string | undefined, number>();
  const credits = new Map<string | undefined, number>();
  for (const t of workflow.transactions?.list ?? []) {
    if (typeof t.amount !== 'number') continue;
    const into = t.type === 'debit' ? debits : t.type === 'credit' ? credits : null;
    into?.set(t.accountType, (into.get(t.accountType) ?? 0) + t.amount);
  }
  let charged = 0;
  let refunded = 0;
  for (const [account, debited] of debits) {
    charged += debited;
    refunded += Math.min(debited, credits.get(account) ?? 0);
  }
  return { charged, refunded };
}

/** Step events to the user's `orchestrator:workflow-update` signal, the URL the main app's
 *  getWorkflowCallbacks builds. */
export function signalCallbacks(endpoint: string | undefined, userId: number) {
  if (!endpoint) return undefined;
  return [
    {
      url: `${endpoint.replace(/\/+$/, '')}/users/${userId}/signals/orchestrator:workflow-update`,
      type: ['step:*' as const],
    },
  ];
}

const QUEUED = new Set(['unassigned', 'preparing', 'scheduled']);

/** A workflow as a My quants row, or null when it holds no quant step. */
export function workflowToQuant(workflow: RawWorkflow): QuantRow | null {
  const step = workflow.steps?.find((s) => s.$type === 'modelQuantization') as
    | {
        status?: string;
        estimatedProgressRate?: number | null;
        input?: { format?: string };
        output?: {
          model?: {
            id?: string;
            available?: boolean;
            blockedReason?: string | null;
            size?: number;
          };
        };
      }
    | undefined;
  if (!workflow.id || !step) return null;
  const meta = (workflow.metadata ?? {}) as Partial<QuantMetadata>;
  const format = step.input?.format ?? 'unknown';
  const status = step.status ?? workflow.status ?? '';
  const blob = step.output?.model;
  const state: QuantState =
    status === 'succeeded'
      ? blob?.blockedReason
        ? 'blocked'
        : blob?.available === false
        ? 'expired'
        : 'ready'
      : QUEUED.has(status) || status === 'processing'
      ? 'running'
      : 'failed';
  const rate = step.estimatedProgressRate;
  const { charged, refunded } = billing(workflow);
  return {
    workflowId: workflow.id,
    createdAt: workflow.createdAt ?? '',
    state,
    format,
    queued: QUEUED.has(status),
    timedOut: status === 'expired',
    // The orchestrator can report an estimate before any worker has the step; only a processing step's means anything.
    progress:
      status === 'processing' && typeof rate === 'number' ? Math.min(Math.max(rate, 0), 1) : null,
    modelVersionId: typeof meta.modelVersionId === 'number' ? meta.modelVersionId : null,
    modelId: typeof meta.modelId === 'number' ? meta.modelId : null,
    modelName: typeof meta.modelName === 'string' ? meta.modelName : 'Unknown model',
    versionName: typeof meta.versionName === 'string' ? meta.versionName : '',
    estimatedSizeKB:
      typeof meta.sourceSizeKB === 'number' && isFormat(format)
        ? estimatedSizeKB(meta.sourceSizeKB, format)
        : null,
    sizeKB: state === 'ready' && typeof blob?.size === 'number' ? blob.size / 1024 : null,
    blobId: state === 'ready' ? blob?.id ?? null : null,
    charged: charged > 0 ? charged : null,
    refunded: refunded > 0 ? refunded : null,
  };
}

/** Reads a version id out of a pasted id or Civitai model URL (`?modelVersionId=` or `/model-versions/`). */
export function parseVersionInput(input: string): number | null {
  const text = input.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const match = /[?&]modelVersionId=(\d+)/.exec(text) ?? /\/model-versions\/(\d+)/.exec(text);
  return match ? Number(match[1]) : null;
}

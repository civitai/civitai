import type { ResourceLoadAvailability } from '~/server/schema/resource-load.schema';
import { DOWNLOAD_STATUS_MAX_IDS } from '~/server/schema/resource-load.schema';
import {
  boostBuysVisibleTime,
  formatDownloadEtaShort,
} from '~/components/ResourceLoad/download-eta';
import {
  isBaseWeightsType,
  settledBoostedEtaSeconds,
  settledEtaSeconds,
} from '~/shared/orchestrator/download-preparation';
import { versionIdFromAir } from '~/shared/utils/air';

/** One model's download, as the queue card shows it. */
export type DownloadRow = {
  lane?: string | null;
  /** 0..1 while transferring. */
  progress?: number | null;
  /** Downloads ahead; shown from 1. */
  queuePosition?: number | null;
  etaSeconds?: number | null;
  boostedEtaSeconds?: number | null;
  /** The lane's per-download cap. Null when uncapped. */
  rateLimitBytesPerSecond?: number | null;
  sizeBytes?: number | null;
  /** Whether this download is base-model weights, from the resource's real model type. */
  isBaseWeights?: boolean;
};

/** A generation's downloads, told through the one holding it back. */
export type DownloadSummary = {
  lane?: string | null;
  transferring: boolean;
  /** Downloads ahead of the slowest model; null before it is queued. */
  queuePosition: number | null;
  etaSeconds: number | null;
  /** From the workflow's preparation at queue time; `etaSeconds` is live, so this is the staler of the two. */
  boostedEtaSeconds: number | null;
  rateLimitBytesPerSecond?: number | null;
  totalBytes: number;
  count: number;
  /** Whether any pending download is base-model weights — the precondition for offering a boost. */
  hasBaseWeights: boolean;
};

/** Undefined for a model with nothing to download — loaded, unsupported, or unreadable. */
export function toDownloadRow(
  availability: ResourceLoadAvailability,
  sizeBytes?: number | null
): DownloadRow | undefined {
  switch (availability.status) {
    case 'loading':
      return {
        lane: availability.lane,
        progress: availability.progress,
        etaSeconds: availability.etaSeconds,
        rateLimitBytesPerSecond: availability.rateLimitBytesPerSecond,
        sizeBytes,
      };
    case 'queued':
      return {
        lane: availability.lane,
        queuePosition: availability.queuePosition,
        etaSeconds: availability.etaSeconds,
        boostedEtaSeconds: availability.boostedEtaSeconds,
        rateLimitBytesPerSecond: availability.rateLimitBytesPerSecond,
        sizeBytes,
      };
    case 'unavailable':
      return { queuePosition: availability.queuePosition, sizeBytes };
    default:
      return undefined;
  }
}

/**
 * One model's row from the workflow's own `preparation` and the model's shared live status.
 *
 * A download is shared by every workflow waiting on the model, so its live lane — and that lane's
 * cap and position — is whoever asked highest, not this workflow. Those come from `preparation`;
 * live status contributes only transfer progress and ETA, and says when the model has landed.
 */
export function mergeDownloadRow(
  prepared: DownloadRow | undefined,
  live: { availability: ResourceLoadAvailability; size?: number | null } | undefined
): DownloadRow | undefined {
  if (!live) return prepared;
  const row = toDownloadRow(live.availability, live.size);
  if (!row) return undefined;
  // Without preparation to read, only the facts that hold for every waiter survive.
  if (!prepared) return { progress: row.progress, sizeBytes: row.sizeBytes };
  return {
    ...prepared,
    progress: row.progress,
    etaSeconds: row.etaSeconds ?? prepared.etaSeconds,
    sizeBytes: prepared.sizeBytes ?? row.sizeBytes,
    // A null cap is a lane without one, so only `undefined` means this workflow's preparation never
    // reported it — and live status is then the same lane's answer, not another waiter's.
    rateLimitBytesPerSecond:
      prepared.rateLimitBytesPerSecond !== undefined
        ? prepared.rateLimitBytesPerSecond
        : row.rateLimitBytesPerSecond,
  };
}

type LiveStatus = {
  modelVersionId: number;
  /** Set on the answer for a picked file rather than the version's default. */
  modelFileId?: number;
  availability: ResourceLoadAvailability;
  size?: number | null;
};

export function downloadPollIds(
  resourceIds: number[],
  preparation: { resources: { resource: string }[] } | undefined
) {
  const waitingOn =
    preparation?.resources
      .map((r) => versionIdFromAir(r.resource))
      .filter((id): id is number => id != null) ?? [];
  return (waitingOn.length ? waitingOn : resourceIds).slice(0, DOWNLOAD_STATUS_MAX_IDS);
}

/**
 * Gates the status poll and the rows together: a disabled query keeps its last response, so rows
 * built after the wait ends would freeze on that snapshot's progress.
 */
export function isAwaitingDownload(preparation: unknown, preparing: boolean) {
  return !!preparation || preparing;
}

/** The file a run picked over its version's default, which the live poll asks about by file. */
export function pickedFileId(resource: { file?: { id: number; isDefault: boolean } }) {
  return resource.file && !resource.file.isDefault ? resource.file.id : undefined;
}

export function buildDownloadRows<
  R extends { id: number; model?: { type?: string }; file?: { id: number; isDefault: boolean } }
>({
  resources,
  preparation,
  preparing,
  live,
}: {
  resources: R[];
  preparation: { resources: (DownloadRow & { resource: string })[] } | undefined;
  preparing: boolean;
  live: LiveStatus[] | undefined;
}) {
  if (!isAwaitingDownload(preparation, preparing)) return [];

  return resources.flatMap((resource) => {
    const prepared = preparation?.resources.find(
      (r) => versionIdFromAir(r.resource) === resource.id
    );
    const fileId = pickedFileId(resource);
    const row = mergeDownloadRow(
      prepared,
      live?.find((x) =>
        fileId != null
          ? x.modelFileId === fileId
          : x.modelVersionId === resource.id && x.modelFileId == null
      )
    );
    if (!row) return [];
    return [{ resource, row: { ...row, isBaseWeights: isBaseWeightsType(resource.model?.type) } }];
  });
}

const maxKnown = (values: (number | null | undefined)[]) => {
  const known = values.filter((value): value is number => value != null);
  return known.length ? Math.max(...known) : null;
};

/**
 * The generation waits on every download, so it is told through the slowest: the longest ETA, or
 * failing that the first one already moving.
 */
export function summarizeDownloads(rows: DownloadRow[]): DownloadSummary | undefined {
  if (!rows.length) return undefined;
  const etaSeconds = maxKnown(rows.map(settledEtaSeconds));
  const gating =
    rows.find((r) => etaSeconds != null && settledEtaSeconds(r) === etaSeconds) ??
    rows.find((r) => r.progress != null) ??
    rows.find((r) => r.lane) ??
    rows[0];
  // Any transfer under way means the generation is not queued, whichever row ended up gating — a
  // warming resource loses gating to a settled one, and "#3 in queue" above "Downloading 1%" is a
  // card contradicting itself.
  const transferring = rows.some((r) => r.progress != null);
  return {
    lane: gating.lane,
    transferring,
    queuePosition: transferring ? 0 : gating.queuePosition ?? null,
    etaSeconds,
    boostedEtaSeconds: maxKnown(rows.map(settledBoostedEtaSeconds)),
    rateLimitBytesPerSecond:
      gating.rateLimitBytesPerSecond !== undefined
        ? gating.rateLimitBytesPerSecond
        : rows.find((r) => r.rateLimitBytesPerSecond !== undefined)?.rateLimitBytesPerSecond,
    hasBaseWeights: rows.some((r) => r.isBaseWeights === true),
    totalBytes: rows.reduce((sum, r) => sum + (r.sizeBytes ?? 0), 0),
    count: rows.length,
  };
}

/** The lane a boost buys. Already in it means there is nothing left to sell. */
const BOOSTED_LANE = 'high';

/** Whether a LANE is the boosted one — `isDownloadBoosted` asks the same of a whole request. */
export const isBoostedLane = (lane?: string | null) => lane === BOOSTED_LANE;

export function isWorthBoosting(
  summary: DownloadSummary | undefined
): summary is DownloadSummary & { boostedEtaSeconds: number } {
  if (!summary || summary.lane === BOOSTED_LANE) return false;
  // The fee is flat per workflow and sized against base-model weights, so some have to be waiting.
  if (!summary.hasBaseWeights) return false;
  return boostBuysVisibleTime(summary.etaSeconds, summary.boostedEtaSeconds);
}

/**
 * Whether this workflow's download has already been boosted.
 *
 * `hasReceipt` is the page's own record of the purchase and outranks both server signals, because
 * they lag a refetch: testers paid twice in that window, once after the lane check alone was added
 * as the fix. A receipt cannot be trusted across a reload — it is per page session — but the two
 * server signals cover that case.
 */
export function isDownloadBoosted({
  downloadPriority,
  lane,
  hasReceipt,
}: {
  downloadPriority?: string | null;
  lane?: string | null;
  hasReceipt: boolean;
}) {
  return hasReceipt || downloadPriority === BOOSTED_LANE || lane === BOOSTED_LANE;
}

export function describeDownload(row: DownloadRow) {
  const { progress, queuePosition } = row;
  const etaSeconds = settledEtaSeconds(row);
  const eta = etaSeconds != null ? ` · ~${formatDownloadEtaShort(etaSeconds)}` : '';
  if (progress != null) return `Downloading ${Math.round(progress * 100)}%${eta}`;
  if (queuePosition != null) return `#${queuePosition + 1} in queue${eta}`;
  return 'Waiting to start';
}

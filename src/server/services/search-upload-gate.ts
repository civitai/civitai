import type { ImageScanningOutput, MediaHashOutput } from '@civitai/orchestration-client';
import { orchestratorNsfwLevelMap } from '~/shared/constants/browsingLevel.constants';

/** The scan gate for search by uploaded image: whether an uploaded blob may be embedded and searched from. */

/** The imageScanning workflow on the blob, as the gate reads it. */
export type SearchUploadScan =
  | { state: 'pending' }
  | { state: 'failed' }
  | {
      state: 'done';
      /** When the scan step finished, as the orchestrator reports it. */
      completedAt?: string | null;
      nsfwLevel: number;
      blocked: boolean;
      minorDetected: boolean;
      childDetected: boolean;
      /** In hex; all zeros is a valid hash. Null when none was taken: such an upload never passes. */
      perceptualHash: string | null;
    };

const HASH_HEX = /^[0-9a-f]{1,16}$/i;

const FAILED_STATUSES = new Set(['failed', 'expired', 'canceled']);

type ScanOutput = Partial<ImageScanningOutput>;

/** `no_human_recognition` is what the orchestrator sends; `no_human_detection` was the reason first assumed. */
export const NO_HUMAN_SKIP_REASONS: readonly string[] = [
  'no_human_recognition',
  'no_human_detection',
];
export const NO_HUMAN_LABEL = 'no_human';

/**
 * An age classifier that skipped the image passes only when it says it found no person and the
 * human recognizer ran and agrees. Any other skip, reason or error fails closed.
 */
export function skippedForNoHuman(
  age: NonNullable<ScanOutput['jointAgeClassification']>,
  human: ScanOutput['humanRecognition']
) {
  return (
    age.ran === false &&
    age.status === 'skipped' &&
    NO_HUMAN_SKIP_REASONS.includes(age.skipReason ?? '') &&
    !age.error &&
    (age.detections ?? []).length === 0 &&
    age.minorDetected !== true &&
    age.childDetected !== true &&
    human?.ran === true &&
    human.label === NO_HUMAN_LABEL
  );
}

/**
 * Pending until the workflow ends; one that ended without a usable scan reads as failed. A scan that
 * finished counts even when the hash step failed the workflow, so what it flagged is still acted on.
 */
export function readSearchUploadScan(workflow: {
  status?: string | null;
  steps?: unknown[] | null;
}): SearchUploadScan {
  const status = workflow.status ?? '';
  if (status !== 'succeeded' && !FAILED_STATUSES.has(status)) return { state: 'pending' };

  const step = (workflow.steps ?? []).find(
    (s) => (s as { $type?: string } | null)?.$type === 'imageScanning'
  ) as { output?: ScanOutput; completedAt?: string | null } | undefined;
  const output = step?.output;
  const nsfwLevel = output?.nsfwLevel ? orchestratorNsfwLevelMap[output.nsfwLevel] : undefined;
  const age = output?.jointAgeClassification;
  if (!output || nsfwLevel === undefined || !age) return { state: 'failed' };
  const noHuman = skippedForNoHuman(age, output.humanRecognition);
  if (age.ran !== true && !noHuman) return { state: 'failed' };
  const hash = (workflow.steps ?? []).find(
    (s) => (s as { $type?: string } | null)?.$type === 'mediaHash'
  ) as { output?: Partial<MediaHashOutput> } | undefined;
  const perceptual = hash?.output?.hashes?.perceptual;
  const usable = status === 'succeeded' && !!perceptual && HASH_HEX.test(perceptual);

  return {
    state: 'done',
    completedAt: step?.completedAt ?? null,
    nsfwLevel,
    blocked: !!output.blockedReason || output.csam === true,
    minorDetected: !!age.minorDetected,
    childDetected: !!age.childDetected,
    perceptualHash: usable ? perceptual : null,
  };
}

export type SearchUploadBlobState =
  | { verdict: 'pending' }
  | { verdict: 'rated'; blockedReason: string | null };

export type SearchUploadVerdict = 'pending' | 'ready' | 'refused';
/** Why an upload was refused: logged with ids only, never told to the uploader. */
export type SearchUploadRefusal =
  | 'scan-failed'
  | 'timed-out'
  | 'blocked'
  | 'minor'
  | 'blob-blocked'
  | 'known-match'
  | 'match-unchecked';
export type SearchUploadDecision =
  | { verdict: 'pending' | 'ready' }
  | { verdict: 'refused'; reason: SearchUploadRefusal };

/**
 * Refused on any block, minor or child flag. Still waiting once `timedOut` is refused, so a scan
 * that never answers never passes.
 */
export function searchUploadVerdict(
  scan: SearchUploadScan,
  blob: SearchUploadBlobState,
  { timedOut }: { timedOut: boolean }
): SearchUploadDecision {
  const refuse = (reason: SearchUploadRefusal) => ({ verdict: 'refused' as const, reason });
  const waiting = timedOut ? refuse('timed-out') : { verdict: 'pending' as const };
  if (scan.state === 'failed') return refuse('scan-failed');
  if (scan.state === 'pending') return waiting;
  if (scan.blocked) return refuse('blocked');
  if (scan.minorDetected || scan.childDetected) return refuse('minor');
  if (blob.verdict === 'pending') return waiting;
  if (blob.blockedReason) return refuse('blob-blocked');
  return { verdict: 'ready' };
}

import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { WorkflowStepTemplate } from '@civitai/orchestration-client';
import { getWorkflow, submitWorkflow } from '@civitai/orchestration-client';
import { isProd } from '~/env/other';
import { isSystemOrchestratorConfigured } from '~/server/services/orchestrator/system-token';
import { dbWrite } from '~/server/db/client';
import {
  ensureFliptInitialized,
  getFliptClientSync,
  getFliptLocalOverride,
} from '~/server/flipt/client';
import { getFeatureFliptKey } from '~/server/services/feature-flags.service';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import {
  blobAir,
  clamFilesScanned,
  clamSignatures,
  uploadConsumerBlob,
} from '~/server/services/orchestrator/consumer-blob-scan';
import { getBucket, getS3Client } from '~/utils/s3-utils';

/**
 * The seam between a delivered Final and the malware scan.
 *
 * The bytes a buyer would download are copied to the orchestrator as a blob and run through its
 * virus and pickle scans. Nothing calls back: the unpack job polls the workflow (`readFinalScan`)
 * and records the malware verdict, which `recordFinalScanResult` in the file service then requires
 * before a Final can pass. A submission that fails, or a scan that cannot reach a verdict, leaves the
 * Final Pending for the job to submit again or give up on; it is never passed for want of a scan.
 *
 * The orchestrator offers no way to delete the blob; it expires on its own.
 */
export type FinalScanTarget = {
  id: number;
  dealId: number;
  s3Key: string;
  mimeType: string;
  size: number;
};

// One unpack job run uploads at most three Finals (the unpack and repack hand-offs and one sweep
// submission), and must finish inside its 40 minute lock.
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const SUBMIT_TIMEOUT_MS = 60_000;
const READ_TIMEOUT_MS = 10_000;

async function uploadBlob(target: FinalScanTarget) {
  const object = await getS3Client().send(
    new GetObjectCommand({ Bucket: await getBucket(), Key: target.s3Key })
  );
  if (!object.Body) throw new Error('Empty object body');
  return uploadConsumerBlob({
    body: object.Body.transformToWebStream(),
    size: target.size,
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });
}

/**
 * Submits one Final to the scan, or does nothing when it is not waiting for one. The attempt is
 * counted before anything is sent, so a file whose submissions keep failing still reaches the
 * attempt limit. Outside production without an orchestrator token nothing is submitted and the
 * Final stays Pending: a scan is never faked.
 */
export async function submitFinalScan(target: FinalScanTarget): Promise<'Pending'> {
  if (!isProd && !isSystemOrchestratorConfigured()) return 'Pending';

  const [claimed] = await dbWrite.$queryRaw<{ attempt: number }[]>`
    UPDATE "ServiceDealFile"
    SET "malwareScanAttempts" = "malwareScanAttempts" + 1, "malwareScanSubmittedAt" = now(),
      "malwareScanStartedAt" = COALESCE("malwareScanStartedAt", now())
    WHERE "id" = ${target.id}::int
      AND "malwareScanStatus" = 'Pending'::"ServiceDealFileScanStatus"
      AND "malwareScanWorkflowId" IS NULL
    RETURNING "malwareScanAttempts" AS "attempt"`;
  if (!claimed) return 'Pending';

  const air = blobAir(await uploadBlob(target));
  const metadata = { fileId: target.id };
  const { data } = await submitWorkflow({
    client: internalOrchestratorClient,
    signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
    body: {
      metadata,
      currencies: [],
      tags: ['civitai', 'creator-services-final-scan'],
      steps: [
        {
          $type: 'modelClamScan',
          name: 'clamScan',
          metadata,
          input: { model: air },
        } as WorkflowStepTemplate,
        {
          $type: 'modelPickleScan',
          name: 'pickleScan',
          metadata,
          input: { model: air },
        } as WorkflowStepTemplate,
      ],
    },
  });
  if (!data?.id) throw new Error('Scan workflow was not accepted');

  await dbWrite.$executeRaw`
    UPDATE "ServiceDealFile" SET "malwareScanWorkflowId" = ${data.id}::text
    WHERE "id" = ${target.id}::int
      AND "malwareScanStatus" = 'Pending'::"ServiceDealFileScanStatus"
      AND "malwareScanWorkflowId" IS NULL
      AND "malwareScanAttempts" = ${claimed.attempt}::int`;
  return 'Pending';
}

/**
 * Whether unpack accepted this Final as a video. Only `unpackVideo` writes `scannedEtag`, after
 * its sniff, length and probe checks and before the content scan (`createScanImage`), so a file
 * that merely has a video name never has it. The marker does not prove the scan: the Final passing
 * still rests on every entry's content scan having Passed (`settleFinals`). A replaced upload is a
 * new row and the key is fixed once Ready, so the scan reads the version the etag names. Anything
 * that writes `scannedEtag` elsewhere widens what this lets through.
 */
export const acceptedAsVideo = (file: { scannedEtag: string | null }) => !!file.scannedEtag;

/** What unpack read a Final's bytes as, when that leaves it no code for a pickle scan to read. */
export type FinalAcceptedAs = 'video' | 'image' | 'text';

/** What a scan workflow says about its file: a verdict, a scan to run again, or nothing yet. */
export type FinalScanReading = 'Passed' | 'Failed' | 'Retry' | 'Running';

type ScanStep = {
  $type?: string;
  output?: {
    status?: string | null;
    output?: string | null;
    infected?: boolean | null;
    scannedFileCount?: number | null;
    dangerousImportsFound?: boolean | null;
    globalImports?: string[] | null;
    dangerousImports?: string[] | null;
    dangerousGlobalCount?: number | null;
  } | null;
};

const TERMINAL = new Set(['succeeded', 'failed', 'expired', 'canceled']);

/**
 * A pickle global as the scan lists it: the tuple repr `'module', 'name'`, decoded first as the
 * model-file scan reads it (`processImport`). Neither part of a real one holds a quote, comma or
 * space. An entry that cannot be decoded counts.
 */
const PICKLE_GLOBAL = /^'([^'\s,]+)', '([^'\s,]+)'$/;
const isPickleGlobal = (entry: string) => {
  try {
    return PICKLE_GLOBAL.test(decodeURIComponent(entry));
  } catch {
    return true;
  }
};

/**
 * Reads a scan workflow. The verdict is in each step's output, never the workflow's status: a
 * workflow that found a virus still succeeds. Anything found fails the file even if the other step
 * did not finish; a pass needs both steps to have run and reported clean. Every other outcome of a
 * finished workflow, including a step status this code does not know, is a scan to run again. A
 * workflow not finished is Running whatever its status, and is abandoned once stale.
 */
export function readFinalScan(
  workflow: { status?: string | null; steps?: unknown[] | null },
  { acceptedAs }: { acceptedAs?: FinalAcceptedAs } = {}
) {
  const steps = (workflow.steps ?? []) as ScanStep[];
  const clam = steps.find((step) => step.$type === 'modelClamScan')?.output;
  const pickle = steps.find((step) => step.$type === 'modelPickleScan')?.output;

  if (clam?.infected === true || clam?.status === 'infected') return 'Failed';
  if (pickle?.dangerousImportsFound === true || pickle?.status === 'dangerousImportsFound')
    return 'Failed';
  // A file a scanner could not fully read is not cleared, and scanning it again reads no more.
  const clamStatus = clam?.status?.toLowerCase();
  if (clamStatus === 'encrypted' || clamStatus === 'limitsexceeded') return 'Failed';
  // A FOUND line is never cleared, whatever the status: a signature is a find, and an alert that the
  // scanner could not read part of the file is the case above.
  if (clamSignatures(clam?.output).length) return 'Failed';
  // A pickle scan reads a model's code; a video, an image or a text document has none, so its parse
  // error says nothing about it, unless the scan read an import from it before it stopped. Plain text
  // that opens with a pickle opcode letter reads as a global named by its next lines, so only an
  // entry shaped like an import counts.
  const pickleParseError = pickle?.status?.toLowerCase() === 'parseerror';
  const parseErrorClears =
    !!acceptedAs &&
    !pickle?.dangerousImports?.length &&
    !pickle?.dangerousGlobalCount &&
    !pickle?.globalImports?.some(isPickleGlobal);
  if (pickleParseError && !parseErrorClears) return 'Failed';
  if (!TERMINAL.has(workflow.status ?? '')) return 'Running';
  if (workflow.status !== 'succeeded') return 'Retry';
  const pickleClean =
    pickle?.status === 'clean' ||
    !!pickle?.status?.startsWith('skipped') ||
    (pickleParseError && parseErrorClears);
  // A virus scan that does not say it read the file has not cleared it.
  const clamClean = clam?.status === 'clean' && clamFilesScanned(clam) > 0;
  return clamClean && pickleClean ? 'Passed' : 'Retry';
}

/** Fetches and reads a scan workflow; null when the orchestrator did not answer. */
export async function getFinalScanReading(
  workflowId: string,
  options: { acceptedAs?: FinalAcceptedAs } = {}
): Promise<FinalScanReading | null> {
  const { data } = await getWorkflow({
    client: internalOrchestratorClient,
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    path: { workflowId },
  });
  if (!data) return null;
  return readFinalScan(data as { status?: string; steps?: unknown[] }, options);
}

/**
 * Whether Finals go to the malware scan. Off means the step is skipped: the Final's
 * `malwareScanStatus` is recorded as NotScanned, never Passed, and every image inside it is still
 * scanned and still decides the verdict.
 *
 * Skipped only on an answer from Flipt: the flag set off, or not created yet. When Flipt cannot be
 * reached the scan stays on, so an outage never lets a Final through unscanned. `isFlipt` turns both
 * cases into false, so this asks the client directly. Read through one synthetic entity, so launch it
 * by setting the flag's `enabled`, not by percentage. A local override (development only) wins.
 */
export async function isFinalsMalwareScanOn() {
  const flagKey = getFeatureFliptKey('creatorServicesFinalsMalwareScan');
  if (!flagKey) return true;
  const override = getFliptLocalOverride(flagKey);
  if (override !== undefined) return override === 'on';
  try {
    await ensureFliptInitialized();
  } catch {
    return true;
  }
  const client = getFliptClientSync();
  if (!client) return true;
  try {
    return client.evaluateBoolean({
      flagKey,
      entityId: '0',
      context: { userId: '0', isModerator: 'false' },
    }).enabled;
  } catch {
    // The client has a config and the flag is not in it.
    return false;
  }
}

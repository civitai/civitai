import { buildKohyaInput, type KohyaRunParams } from './kohya-training';
import { kohyaDefaults } from './data/kohya';
import {
  isFlux2,
  MODEL_CARDS,
  trainingLearningRates,
  versionStepDefault,
} from './data/trainingModels';
import {
  parseAiToolkitOptions,
  trainingIgnoredWarnings,
  type AiToolkitOptions,
} from '@civitai/shared/training-options';
import type { AiToolkitTrainingInput } from '@civitai/orchestration-client';
import type { TrainingRunInput } from './train-core';
// Client-safe orchestrator reads: everything here takes an already-built SDK client, so it runs
// in the browser (the web-component build) as well as in the shell's server routes, which wrap
// these with an env-configured client (lib/server/orchestrator.ts).
import type { createCivitaiClient } from '@civitai/orchestration-client';
import {
  getConsumerBlobUploadUrl,
  getWorkflow,
  invokeBlobArchiveStepTemplate,
  queryWorkflows,
  refreshBlob,
  submitWorkflow,
  type BlobArchiveEntry,
  type BuzzClientAccount,
  type WorkflowStepTemplate,
} from '@civitai/orchestration-client';
import {
  CIVITAI_TAG,
  TRAINING_TAG,
  epochArchiveParts,
  workflowToDetail,
  workflowToRow,
  type ArchiveKind,
  type DatasetItem,
  type GenerationItem,
  type TrainingDetail,
  type TrainingRow,
} from '$lib/data/trainingRows';
import { withoutCallbacks } from '$lib/workflow-redaction';
import type { Media } from '$lib/data/trainingModels';

export type OrchestratorClient = ReturnType<typeof createCivitaiClient>;

// The Buzz accounts a Studio workflow may draw from — a caller's `currencies` is filtered to this set
// so a tampered/garbage body can't send an arbitrary account to the orchestrator.
const ALLOWED_CURRENCIES: BuzzClientAccount[] = ['yellow', 'blue', 'green'];

/** `input` filtered to the allowed accounts, in its order; `fallback` when nothing valid is left. */
export function resolveCurrencies(
  input: string[] | undefined,
  fallback: BuzzClientAccount[]
): BuzzClientAccount[] {
  const picked = (input ?? []).filter((c): c is BuzzClientAccount =>
    ALLOWED_CURRENCIES.includes(c as BuzzClientAccount)
  );
  return picked.length ? picked : fallback;
}

/** Days of history the reconnect list pulls — matches the main app's 30-day workflow retention. */
export const RETENTION_DAYS = 30;

export { isFlux2 };

const isHtmlPage = (body: string) => /^\s*<(!doctype|html)/i.test(body);

/** An edge error page (Cloudflare's 5xx) comes back as a whole HTML document — never show the markup. */
function describeHtmlPage(body: string): string {
  const status = body.match(/cf-error-(\d{3})|Error reference number:\s*(\d{3})/i);
  const code = status?.[1] ?? status?.[2];
  return `the training service is unavailable right now${
    code ? ` (HTTP ${code})` : ''
  } — try again in a minute`;
}

// Callback configuration is the server's own and never the user's to fix.
const CALLBACK_ERROR_KEY = /(^|[.$[])callbacks\b/i;

/** A rejected step comes back as RFC-9110 ProblemDetails (`.title` + a `.errors` field→messages map), a
 *  plain error as `.detail`; surface whichever is present, including the per-field validation errors so a
 *  bad body says which field, not just "One or more validation errors occurred". `status` (the response's,
 *  when the caller has it) names an otherwise empty failure, e.g. a 502 during an outage. */
export function describeSubmitError(error: unknown, status?: number): string {
  if (typeof error === 'string' && error)
    return isHtmlPage(error) ? describeHtmlPage(error) : error;
  const e = error as
    | { detail?: string; title?: string; errors?: Record<string, string[] | string> }
    | undefined;
  if (e?.errors && typeof e.errors === 'object') {
    const fields = Object.entries(e.errors)
      .filter(([key]) => !CALLBACK_ERROR_KEY.test(key))
      .map(([key, val]) => `${key}: ${Array.isArray(val) ? val.join('; ') : val}`)
      .join(' | ');
    if (fields) return `${e.title ?? 'validation failed'} — ${fields}`;
  }
  return (
    e?.detail ??
    e?.title ??
    (status ? `the training service answered HTTP ${status}` : 'no data returned')
  );
}

// The orchestrator's refusal of a training submit whose dataset blobs aren't ready yet. The message is a
// fallback for an orchestrator that predates the code; a different code never matches on the message.
const NOT_READY_CODE = 'trainingDataNotReady';
const NOT_READY_MESSAGE = /^trainingData blob '[^']*' is not available for training yet/;

export function isTrainingDataNotReady(error: unknown, status: number | undefined): boolean {
  if (status !== 400 || !error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; errors?: Record<string, unknown> };
  if (e.code != null) return e.code === NOT_READY_CODE;
  const { messages, ...otherErrors } = e.errors ?? {};
  return (
    Object.keys(otherErrors).length === 0 &&
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.every((m) => typeof m === 'string' && NOT_READY_MESSAGE.test(m))
  );
}

/** Reduce a dataset `air` to the blob id the consumer endpoint wants. Three stored forms: an uploaded blob
 *  is an AIR URN (`urn:air:…:blob@<key>` — the key is after `@`); a generation is a full
 *  `/v2/consumer/blobs/{key}.ext` URL (the key is the last path segment); anything else is already a bare
 *  key. Query/signature is stripped in every case. */
export function blobIdFromAir(air: string): string {
  const marker = '/v2/consumer/blobs/';
  const idx = air.indexOf(marker);
  if (idx >= 0) return air.slice(idx + marker.length).split('?')[0];
  if (air.startsWith('urn:air:')) return (air.split('@').pop() ?? air).split('?')[0];
  return air.split('?')[0];
}

/** More blobs than any dataset the app builds; a bigger request is refused. */
export const MAX_DATASET_BLOBS = 2000;

/** A request body's list of dataset blob ids. */
export const isDatasetBlobIds = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length <= MAX_DATASET_BLOBS &&
  v.every((id) => typeof id === 'string' && id.length > 0 && id.length < 512);

/** Runs `fn` over `items` with at most `concurrency` in flight. No new item starts once `stop()` is true. */
export async function forEachPooled<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  stop: () => boolean = () => false
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop()) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

/** The orchestrator's authenticated GET URL for one of the caller's dataset blobs (fetch with
 *  `Authorization: Bearer <token>`). Shared by the shell's proxy route and the element's direct fetch. */
export function consumerBlobUrl(endpoint: string, air: string, workflowId?: string): string {
  const base = endpoint.replace(/\/+$/, '');
  const blobId = encodeURIComponent(blobIdFromAir(air));
  return `${base}/v2/consumer/blobs/${blobId}${
    workflowId ? `?workflowId=${encodeURIComponent(workflowId)}` : ''
  }`;
}

/** A fresh signed URL for a dataset blob, read outside any run. `consumerBlobUrl` with the run's id
 *  serves the blocked placeholder for a mature blob when the run's mature content is restricted (a
 *  non-member's Blue paid for it), so a download would be blurred; this URL serves the blob itself. */
export async function signedBlobUrl(
  client: OrchestratorClient,
  air: string
): Promise<{ url: string; nsfwLevel?: string }> {
  const { data, response } = await refreshBlob({ client, path: { blobId: blobIdFromAir(air) } });
  if (!data?.url)
    throw new Error(`Dataset image unavailable (${response?.status ?? 'no response'})`);
  return { url: data.url, nsfwLevel: data.nsfwLevel ?? undefined };
}

/** The caller's training runs from the orchestrator, newest first, mapped to list rows. */
export async function listTrainingWorkflows(client: OrchestratorClient): Promise<TrainingRow[]> {
  const workflows = await queryRecentWorkflows(client, [CIVITAI_TAG, TRAINING_TAG]);
  return workflows.map(workflowToRow).filter((r): r is TrainingRow => r !== null);
}

/** The caller's workflows carrying every one of `tags`, newest first, within the retention window. */
export async function queryRecentWorkflows(
  client: OrchestratorClient,
  tags: string[],
  opts: { signal?: AbortSignal } = {}
) {
  const fromDate = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await queryWorkflows({
    client,
    query: { tags, take: 100, fromDate, hideMatureContent: false },
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!data) throw new Error(`queryWorkflows failed: ${error?.detail ?? 'no data returned'}`);
  return (data.items ?? []).map((w) => withoutCallbacks(w));
}

/** Server-side single-workflow reads, returned without the workflow's `callbacks`. */
export async function readWorkflow(client: OrchestratorClient, workflowId: string) {
  const result = await getWorkflow({ client, path: { workflowId } });
  return { ...result, data: result.data && withoutCallbacks(result.data) };
}

/** Workflow statuses that end a run — a poll stops on any of them. */
export const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'expired', 'canceled']);

const GENERATION_TAG = 'gen';
const MEDIA_TAG: Record<Media, string> = { image: 'img', video: 'vid', audio: 'aud' };
/** A picker grid caps out well before this; enough to cover a heavy day of generations. */
export const MAX_GENERATION_ITEMS = 200;

/** One output blob off a raw workflow step, across all media shapes (image/video/audio). */
export interface OutputBlob {
  id: string;
  available: boolean;
  url?: string | null;
  previewUrl?: string | null;
  blockedReason?: string | null;
  type?: string;
  nsfwLevel?: string | null;
}
/** An output blob a dataset or picker can use: scanned clean, available, and with a URL. */
export const isUsableBlob = (blob: OutputBlob): blob is OutputBlob & { url: string } =>
  blob.available && !blob.blockedReason && !!blob.url;

interface RawStep {
  $type?: string;
  output?: {
    blobs?: OutputBlob[];
    images?: OutputBlob[];
    blob?: OutputBlob | null;
    video?: OutputBlob | null;
    additionalVideos?: OutputBlob[] | null;
  };
}

// The orchestrator's queryGeneratedImages feed normalizes step outputs SERVER-SIDE, so its clients read a
// flat `step.images`. We call the raw SDK queryWorkflows, which returns un-normalized steps, so we mirror
// the relevant branches of the main app's `normalizeStepOutput`: which output field holds the media
// depends on the step `$type` (`comfy`→blobs, `textToImage`/`imageGen`→images, upscalers→blob, …).
function stepBlobsForMedia(step: RawStep, media: Media): OutputBlob[] {
  const output = step.output;
  if (!output) return [];
  const arr = (v: OutputBlob[] | null | undefined) => v ?? [];
  const one = (v: OutputBlob | null | undefined) => (v ? [v] : []);

  if (media === 'image') {
    switch (step.$type) {
      case 'comfy':
        return arr(output.blobs);
      case 'imageGen':
      case 'textToImage':
      case 'model3DPreview':
        return arr(output.images);
      case 'imageUpscaler':
      case 'preprocessImage':
        return one(output.blob);
      default:
        return [];
    }
  }
  if (media === 'video') {
    switch (step.$type) {
      case 'videoGen':
        return [...one(output.video), ...arr(output.additionalVideos)];
      case 'videoUpscaler':
      case 'videoEnhancement':
      case 'videoInterpolation':
        return one(output.video);
      default:
        return [];
    }
  }
  // audio: aceStepAudio emits a VideoBlob (audio + cover) or an AudioBlob — only the latter is trainable audio.
  if ((step.$type === 'aceStepAudio' || step.$type === 'yuE2') && output.blob?.type === 'audio')
    return one(output.blob);
  return [];
}

/** The caller's recent generated media of one type, as pick-able blobs — pulled from their generation
 *  workflows (tagged civitai/gen/<media>), taking each step's available, unblocked output blobs. The URL
 *  is presigned and short-lived: the picker uses it for previews, and the dataset is seeded by blob id
 *  (already scanned, so `addFromBlobs` skips upload). */
export async function listGenerations(
  client: OrchestratorClient,
  media: Media
): Promise<GenerationItem[]> {
  const workflows = await queryRecentWorkflows(client, [
    CIVITAI_TAG,
    GENERATION_TAG,
    MEDIA_TAG[media],
  ]);

  const items: GenerationItem[] = [];
  const seen = new Set<string>();
  for (const workflow of workflows) {
    for (const step of (workflow.steps ?? []) as RawStep[]) {
      for (const blob of stepBlobsForMedia(step, media)) {
        if (isUsableBlob(blob) && !seen.has(blob.id)) {
          seen.add(blob.id);
          items.push({
            blobId: blob.id,
            url: blob.url,
            previewUrl: blob.previewUrl ?? blob.url,
            nsfwLevel: blob.nsfwLevel ?? undefined,
          });
        }
      }
    }
    if (items.length >= MAX_GENERATION_ITEMS) break;
  }
  return items.slice(0, MAX_GENERATION_ITEMS);
}

/** A representative dataset size for a pre-dataset "from" quote. Under step-based pricing the image count
 * barely moves the estimate — steps (omitted here, so the orchestrator uses the ecosystem's default) drive
 * it — so any plausible count works. */
const WHATIF_IMAGE_COUNT = 20;
// License fees are only priced when a run generates samples, so a whatif must always carry non-empty
// prompts or the estimate silently drops the fee the real submission incurs (mirrors the main app).
const WHATIF_SAMPLE_PROMPTS = ['sample prompt', 'sample prompt', 'sample prompt'];
// Which Buzz wallets may pay — the standard user spend set. It gates the payment source, not the price,
// so the estimated total is the same for any non-empty set; required on the workflow body regardless.
export const WHATIF_CURRENCIES: BuzzClientAccount[] = ['yellow', 'blue'];

/** Price one step without submitting it (`whatif`): the total Buzz cost, or null when unpriced. */
export async function whatIfCost(
  client: OrchestratorClient,
  step: WorkflowStepTemplate,
  what: string
): Promise<number | null> {
  const { data, error } = await submitWorkflow({
    client,
    body: { steps: [step], currencies: WHATIF_CURRENCIES },
    query: { whatif: true },
  });
  if (!data) throw new Error(`${what} failed: ${describeSubmitError(error)}`);
  return data.cost?.total ?? null;
}

/**
 * Every field the ORCHESTRATOR prices must be expressible here, because Review's "this is what
 * Start will charge" claim rests on the whatif and the submit describing the same config. Two
 * submit-side fields are deliberately absent — sample-prompt COUNT and the chosen currency set —
 * because both are price-neutral by PROBED orchestrator behavior (2026-09-22: identical quotes at
 * 1/3/6 prompts and for ['green'] vs ['yellow','blue']), not by any contract. If the orchestrator
 * ever starts pricing either, this type must grow the field or Review misquotes silently.
 */
export interface TrainingWhatIfInput
  extends AiToolkitOptions,
    Partial<KohyaRunParams>,
    Partial<
      Pick<
        TrainingRunInput,
        | 'batchSize'
        | 'unetLr'
        | 'textEncoderLr'
        | 'lrScheduler'
        | 'optimizer'
        | 'networkDim'
        | 'networkAlpha'
        | 'noiseOffset'
        | 'minSnrGamma'
        | 'flipAugmentation'
        | 'shuffleTokens'
        | 'keepTokens'
      >
    > {
  ecosystem: string;
  modelVariant?: string;
  /** The base checkpoint AIR. Required by the `flux2-dev` path; on ai-toolkit it pins the base the
   * submit will pin (shared-ecosystem cards like Illustrious would otherwise quote/train the
   * ecosystem default). Price-neutral, but the whatif and the real submit MUST stay identical. */
  model?: string;
  /** Defaults to AI Toolkit; the quote uses the chosen engine's submission contract. */
  engine?: string;
  /** Ecosystem-specific version selector (e.g. the `qwen` ecosystem's `version` field). */
  version?: string;
  /** An edit LoRA (`isEditTraining`), priced as the submit will run it. */
  editTraining?: boolean;
  /** Omitted, the orchestrator prices its per-ecosystem default step budget, which need not be the
   *  Review step's default (`versionStepDefault`). */
  steps?: number;
  /** Saved-checkpoint count — it moves the real price (~±5⚡ per checkpoint around the default 10). */
  epochs?: number;
  imageCount?: number;
}

// Representative defaults for the `imageResourceTraining` (flux2-dev) path — that schema requires an
// epoch/repeat/resolution budget rather than deriving one, so a "from" quote uses a modest fixed config.
const WHATIF_FLUX2 = { resolution: 1024, maxTrainEpochs: 10, numRepeats: 200, trainBatchSize: 1 };

export interface TrainingQuote {
  cost: number | null;
  warnings: string[];
}

export async function trainingWhatIf(
  client: OrchestratorClient,
  input: TrainingWhatIfInput
): Promise<number | null> {
  return (await trainingPreview(client, input)).cost;
}

export async function trainingPreview(
  client: OrchestratorClient,
  input: TrainingWhatIfInput
): Promise<TrainingQuote> {
  const count = input.imageCount ?? WHATIF_IMAGE_COUNT;
  if (input.engine === 'kohya') {
    const version =
      MODEL_CARDS.flatMap((c) => c.versions).find((v) => v.air === input.model) ??
      MODEL_CARDS.flatMap((c) => c.versions).find((v) => v.ecosystem === input.ecosystem);
    if (!version) throw new Error('Unsupported Kohya model family.');
    const defaults = kohyaDefaults(version);
    const config = buildKohyaInput(
      {
        ...defaults,
        ...input,
        steps: input.steps ?? versionStepDefault(version.key),
        epochs: input.epochs ?? defaults.epochs,
        trigger: '',
        prompts: WHATIF_SAMPLE_PROMPTS,
      },
      { type: 'zip', sourceUrl: 'https://fake', count },
      'none'
    );
    const cost = await whatIfCost(
      client,
      { $type: 'training', priority: 'normal', input: config } as unknown as WorkflowStepTemplate,
      'training whatif'
    );
    return { cost, warnings: [] };
  }

  const { lr, textEncoderLr } = trainingLearningRates(
    input.ecosystem,
    input.optimizer,
    input.unetLr,
    input.textEncoderLr
  );
  // The SDK type marks server-computed fields (defaultSteps, usesStepPricing, …) as required outputs we
  // must not send; cast past them, as the main app's training step builders do.
  const step = (isFlux2(input.engine)
    ? {
        $type: 'imageResourceTraining',
        priority: 'normal',
        input: {
          loraName: '',
          model: input.model,
          trainingData: 'https://fake',
          trainingDataImagesCount: count,
          samplePrompts: WHATIF_SAMPLE_PROMPTS,
          negativePrompt: '',
          engine: input.engine,
          ...WHATIF_FLUX2,
        },
      }
    : {
        $type: 'training',
        priority: 'normal',
        input: {
          engine: 'ai-toolkit',
          ...(parseAiToolkitOptions(
            { ...input, engine: input.engine ?? 'ai-toolkit' },
            input
          ) satisfies Pick<AiToolkitTrainingInput, keyof AiToolkitOptions>),
          batchSize: input.batchSize,
          lr,
          textEncoderLr,
          trainTextEncoder: textEncoderLr === undefined ? undefined : textEncoderLr > 0,
          lrScheduler: input.lrScheduler,
          optimizerType: input.optimizer?.toLowerCase(),
          networkDim: input.networkDim,
          networkAlpha: input.networkAlpha,
          noiseOffset: input.noiseOffset,
          flipAugmentation: input.flipAugmentation,
          shuffleTokens: input.shuffleTokens,
          keepTokens: input.keepTokens,
          ...(['sd1', 'sdxl'].includes(input.ecosystem) ? { minSnrGamma: input.minSnrGamma } : {}),
          ecosystem: input.ecosystem,
          ...(input.model ? { model: input.model } : {}),
          ...(input.modelVariant ? { modelVariant: input.modelVariant } : {}),
          ...(input.version ? { version: input.version } : {}),
          ...(input.editTraining ? { isEditTraining: true } : {}),
          trainingData: { type: 'zip', sourceUrl: 'https://fake', count },
          samples: { prompts: WHATIF_SAMPLE_PROMPTS },
          ...(input.steps ? { steps: input.steps } : {}),
          ...(input.epochs ? { epochs: input.epochs } : {}),
        },
      }) as unknown as WorkflowStepTemplate;

  const { data, error } = await submitWorkflow({
    client,
    body: { steps: [step], currencies: WHATIF_CURRENCIES },
    query: { whatif: true },
  });
  if (!data) throw new Error(`training whatif failed: ${describeSubmitError(error)}`);
  return { cost: data.cost?.total ?? null, warnings: trainingIgnoredWarnings(data.steps) };
}

/** Mint a short-lived presigned URL for a single dataset blob. The browser POSTs the file straight to
 *  `uploadUrl` (offloading the bytes from us); that POST scans the media and returns the registered blob.
 *  One URL per file, as the main app's per-image upload does. */
export async function blobUploadUrl(
  client: OrchestratorClient
): Promise<{ uploadUrl: string; expiresAt: string }> {
  const { data, error } = await getConsumerBlobUploadUrl({ client });
  if (!data) throw new Error(`blob upload url failed: ${error?.detail ?? 'no data returned'}`);
  return { uploadUrl: data.uploadUrl, expiresAt: data.expiresAt };
}

/** One training run's detail (the Open screen), or null if it's gone / not the caller's / not mappable. */
export async function getTrainingWorkflow(
  client: OrchestratorClient,
  workflowId: string
): Promise<TrainingDetail | null> {
  const { data, error } = await readWorkflow(client, workflowId);
  if (!data) {
    if (error?.status === 404) return null;
    throw new Error(`getWorkflow failed: ${error?.detail ?? 'no data returned'}`);
  }
  return workflowToDetail(data);
}

/** A run's dataset (blob airs + captions, and an edit run's pair paths) — for Remix / "reuse a dataset".
 *  Empty for a run whose dataset isn't blob-backed (older or Flux.2). The token scopes to the caller, so this only reads their own runs. */
export async function getRunDataset(
  client: OrchestratorClient,
  workflowId: string
): Promise<DatasetItem[]> {
  const detail = await getTrainingWorkflow(client, workflowId);
  return detail?.dataset ?? [];
}

/** The run id names no workflow the caller can read. */
export class RunNotFoundError extends Error {}
/** The run has no epoch with a downloadable blob yet. */
export class NothingToArchiveError extends Error {}
/** The orchestrator refused the archive request itself (a 4xx) — not retryable as-is. */
export class ArchiveRejectedError extends Error {}

export interface EpochArchive {
  /** Signed URL that streams the zip. */
  url: string;
  archiveName: string;
  entryCount: number;
  expiresAt?: string;
}

/** A run's checkpoint weights (or its sample images) as zips — the orchestrator's blobArchive recipe
 *  over the run's own blobs, one archive per part of `epochArchiveParts` (usually one). The workflow is
 *  re-read here rather than trusting a client-supplied blob list, so a caller can only archive blobs
 *  the token already scopes to. The zips are built and streamed by the orchestrator; nothing is
 *  buffered here. */
export async function createEpochArchive(
  client: OrchestratorClient,
  workflowId: string,
  kind: ArchiveKind
): Promise<EpochArchive[]> {
  const { data: wf, error: getError } = await readWorkflow(client, workflowId);
  if (!wf) {
    if (getError?.status === 404) throw new RunNotFoundError('archive: run not found');
    throw new Error(`archive: getWorkflow failed (${getError?.detail ?? 'no data returned'})`);
  }
  const parts = epochArchiveParts(wf, kind);
  if (parts.length === 0)
    throw new NothingToArchiveError(`archive: no ${kind} are ready to download yet`);
  const archives: EpochArchive[] = [];
  for (const { entries, archiveName } of parts) {
    const { data, error, response } = await invokeBlobArchiveStepTemplate({
      client,
      body: { entries: entries as BlobArchiveEntry[], archiveName, format: 'zip' },
    });
    if (!data?.url) {
      const status = response?.status ?? (error as { status?: number } | undefined)?.status;
      if (typeof status === 'number' && status >= 400 && status < 500)
        throw new ArchiveRejectedError(`archive refused: ${describeSubmitError(error, status)}`);
      throw new Error(`archive failed: ${describeSubmitError(error, status)}`);
    }
    archives.push({
      url: data.url,
      archiveName,
      entryCount: data.entryCount,
      expiresAt: data.expiresAt ?? undefined,
    });
  }
  return archives;
}

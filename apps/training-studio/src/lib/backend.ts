import type { TrainingQuote } from './orchestrator-core';
// The data half of the host seam ($lib/host): every read/write the flow UI performs, so the same
// components run against the SvelteKit shell (relative /api routes — $lib/shell-backend) or the
// web-component host (direct @civitai/orchestration-client calls — $lib/element/backend).
import type { FromPrices, Media } from '$lib/data/trainingModels';
import type {
  ArchiveKind,
  DatasetItem,
  GenerationItem,
  TrainingDetail,
  TrainingRow,
} from '$lib/data/trainingRows';
import type { EpochArchive, TrainingWhatIfInput } from '$lib/orchestrator-core';
import type {
  EditGenerationItem,
  EditImageOption,
  EditImageRequest,
  SuggestRequest,
} from '$lib/edit-helpers-core';
import type { TrainingServiceStatus } from '$lib/service-status-core';
import type { SubmittedBatch, TrainingRunInput } from '$lib/train-core';

export type { TrainingWhatIfInput } from '$lib/orchestrator-core';
export type {
  EditGenerationItem,
  EditImageOption,
  EditImageRequest,
  SuggestRequest,
} from '$lib/edit-helpers-core';

export type { SubmittedBatch, TrainingItem } from '$lib/train-core';
export type { AutoLabelItem, AutoLabelMode, AutoLabelResult } from '$lib/autolabel-core';
import type { AutoLabelItem, AutoLabelMode, AutoLabelResult } from '$lib/autolabel-core';
import type { DatasetLimit } from '$lib/dataset-limit';
import type { DatasetRatingCount, SubmitRating } from '$lib/dataset-rating';
import type { ReadinessCheck, ReadinessProbe } from '$lib/upload-readiness';

/** One run's fully-resolved training config, as `submitTraining` sends it (the wire contract of the
 *  shell's POST /api/train): the core's `TrainingRunInput` minus the continue-only field, with the
 *  user's Review-step `currencies` choice required (validated at submit). */
export type TrainingRunPayload = Omit<TrainingRunInput, 'continueFrom' | 'currencies'> & {
  currencies: string[];
};

/** A dataset blob's bytes and the scan rating the orchestrator serves with them (`X-NSFW-Level`). */
export interface DatasetBlob {
  blob: Blob;
  nsfwLevel?: string;
}

export interface StudioBackend {
  listTrainings(): Promise<TrainingRow[]>;
  getRunDetail(workflowId: string): Promise<TrainingDetail>;
  /** Whether the run's model (and, when given, the run's version on it) still counts for this user
   *  (not missing, not deleted by its owner), answered by the main app. Rejects when it can't tell. */
  modelLive(modelId: number, modelVersionId?: number): Promise<boolean>;
  /** Why this custom base AIR can't be trained on, or null when it can. Rejects when the lookup
   *  can't tell; the submit checks again either way. */
  customModelProblem(air: string): Promise<string | null>;
  getRunDataset(workflowId: string): Promise<DatasetItem[]>;
  /** One dataset image/video/audio blob. Blobs need auth (shell: the session-gated proxy; element: a
   *  Bearer fetch against the orchestrator), so views turn these into object URLs — a bare URL for a
   *  dataset blob is never browser-fetchable in the element. */
  datasetBlob(air: string, workflowId: string): Promise<DatasetBlob>;
  /** One of the run's sample images, always read through the run, so its mature restriction holds
   *  (a sample is generated output, never the user's own upload). */
  sampleBlob(air: string, workflowId: string): Promise<Blob>;
  listGenerations(media: Media): Promise<GenerationItem[]>;
  /** Presigned blob upload target. The upload PUT/POST itself goes straight to the orchestrator
   *  ($lib/upload) — this only mints the URL. */
  uploadUrl(signal: AbortSignal): Promise<{ uploadUrl: string }>;
  autoLabelSubmit(
    items: AutoLabelItem[],
    mode: AutoLabelMode,
    media: Media
  ): Promise<{ workflowId: string }>;
  autoLabelPoll(
    workflowId: string,
    signal: AbortSignal
  ): Promise<{ done: boolean; results: AutoLabelResult[] }>;
  /** `rating` rides along for the log only. */
  submitTraining(runs: TrainingRunPayload[], rating?: SubmitRating): Promise<SubmittedBatch>;
  /** The server's mature count for these dataset blobs under the v2 rating, which also starts rating
   *  the rest. Absent, or `enabled: false`, means Review counts from the upload rating. */
  datasetRating?(blobIds: string[]): Promise<DatasetRatingCount>;
  /** Whether the orchestrator will limit this run's rating, and the dataset files that cause it; null
   *  when it won't. Absent means Review shows no warning. */
  datasetLimit?(run: TrainingRunPayload, blobIds: string[]): Promise<DatasetLimit | null>;
  /** The training ecosystems whose base model licence this user has yet to accept. Absent means
   *  Review doesn't ask, and the submit's own refusal decides. */
  pendingLicenses?(): Promise<string[]>;
  acceptLicense?(ecosystem: string): Promise<void>;
  /** Where each of these dataset files stands for training. Absent, or `enabled: false`, means Review
   *  doesn't wait and the submit's own refusal decides. */
  datasetReadiness?(blobIds: string[]): Promise<ReadinessProbe>;
  /** Whether the orchestrator would take this run's dataset now (a whatif; never charges). */
  datasetReadyToTrain?(run: TrainingRunPayload): Promise<ReadinessCheck>;
  /** The caller's recent single-image edits, one per result — the edit Data step's "From my edit
   *  generations". */
  listEditGenerations(): Promise<EditGenerationItem[]>;
  /** What one "create the after image" run from this starting image costs; null when unpriced. */
  editImageQuote(imageUrl: string): Promise<number | null>;
  /** Generates after-image options from a starting image. Charges the caller, so the prompt goes
   *  through the main app's prompt check first and a refusal rejects with its reason. */
  editImageSubmit(req: EditImageRequest): Promise<{ workflowId: string }>;
  editImagePoll(
    workflowId: string,
    signal: AbortSignal
  ): Promise<{ done: boolean; options: EditImageOption[] }>;
  /** What one suggested instruction costs; null when unpriced. */
  suggestQuote(): Promise<number | null>;
  /** Asks a vision model for a pair's instruction. Charges the caller. */
  suggestSubmit(req: SuggestRequest): Promise<{ workflowId: string }>;
  suggestPoll(workflowId: string, signal: AbortSignal): Promise<{ done: boolean; text?: string }>;
  rename(workflowId: string, name: string): Promise<void>;
  /** Signed streaming URLs for zips of every ready checkpoint's weights, or its sample images — usually
   *  one zip, more when one would overflow the archive URL. */
  epochArchive(workflowId: string, kind: ArchiveKind): Promise<EpochArchive[]>;
  /** Refused unless `canDeleteRun` holds for the run's current state. */
  deleteTraining(workflowId: string): Promise<void>;
  continueQuote(
    workflowId: string,
    fromEpoch: number,
    addEpochs: number,
    currencies: string[]
  ): Promise<{ cost: number | null; steps?: number; matureCount: number }>;
  /** `matureCount` is the count the quote showed; refused with `MatureRepriceError`, charging nothing,
   *  when the server rates the source mature after a quote that was not, on a charge that would spend Green. */
  continueRun(
    workflowId: string,
    fromEpoch: number,
    addEpochs: number,
    currencies: string[],
    matureCount: number
  ): Promise<string>;
  /** The new-flow per-card "from" quotes. */
  getFromPrices(): Promise<FromPrices>;
  /** Real whatif for ONE run's exact config (steps/epochs/base) — what the Review step's Final
   *  price shows. Orchestrator pricing has a base fee and per-epoch terms, so scaling the "from"
   *  quote misprices; only this number matches what Start will charge. Null = unpriced. */
  quoteRun(input: TrainingWhatIfInput): Promise<TrainingQuote | null>;
  /** Spendable balances; null when unavailable (the header keeps its last value). */
  getBuzz(): Promise<{ yellow: number; green: number; blue: number } | null>;
  /** The training service status moderators set on the main app; null when the host can't read it. */
  getServiceStatus(): Promise<TrainingServiceStatus | null>;
  /** A membership plan to offer on Review, as the host words it; null = offer nothing. */
  getMembershipOffer(): Promise<MembershipOffer | null>;
}

/** The main app's inline membership upsell, as display strings (`getInlineMembershipOffer`). */
export type MembershipOffer = { headline: string; detail: string; priceLabel: string };

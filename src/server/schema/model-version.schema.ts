import { aiToolkitOptionSchema } from '@civitai/shared/training-options';
import type { ModelVersionTerms, RightsAffirmation } from '@civitai/buzz';
import type { BaseModelAttestation } from '~/shared/constants/base-model-attestation.constants';
import type { ShowcaseOpensOn } from '~/shared/constants/version-showcase.constants';
import { MAX_LICENSING_FEE, maxLicensingFeeCeiling } from '@civitai/buzz';
import * as z from 'zod';
// The catalogue-free path: the barrel builds the whole catalogue, and client bundles import this schema.
import { samplingModes } from '@civitai/shared/basemodel2/model';
import { MAX_DONATION_GOAL, MIN_DONATION_GOAL } from '~/shared/constants/donation-goal.constants';
import {
  LORA_STRENGTH_BOUNDS,
  TURBO_VARIANT_MODEL_TYPES,
} from '~/shared/constants/generation.constants';
import { isKnownBaseModel } from '@civitai/shared/basemodel2';
import { constants } from '~/server/common/constants';
import { imageInputSchema } from '~/server/schema/image.schema';
import { modelFileSchema } from '~/server/schema/model-file.schema';
import type { ModelMeta } from '~/server/schema/model.schema';
import {
  metricVisibilityChoicesSchema,
  metricVisibilityMetaFromChoices,
} from '~/server/utils/model-metric-privacy';
import { getSanitizedStringSchema } from '~/server/schema/utils.schema';
import {
  CSS_COLOR,
  DEFAULT_ALLOWED_ATTRIBUTES,
  type santizeHtmlOptions,
} from '~/utils/html-sanitize-helpers';
import {
  LicensingFeeSettlementCurrency,
  LicensingFeeType,
  ModelStatus,
  ModelType,
  ModelUploadType,
  ModelUsageControl,
  ModelVersionMonetizationType,
  ModelVersionSponsorshipSettingsType,
  TrainingStatus,
} from '~/shared/utils/prisma/enums';
import { isAir } from '~/utils/string-helpers';
import {
  aiToolkitLrSchedulerTypes,
  aiToolkitOptimizerTypes,
  engineTypes,
  loraTypes,
  lrSchedulerTypes,
  optimizerTypes,
  trainingBaseModelType,
} from '~/utils/training';

export type RecipeModelInput = z.infer<typeof recipeModelSchema>;
export const recipeModelSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  name: z.string(),
  type: z.enum(['version', 'result', 'unknown']),
});

export type RecipeInput = z.infer<typeof recipeSchema>;
export const recipeSchema = z.object({
  id: z.string().default(() => crypto.randomUUID()),
  type: z.enum(['sum', 'diff']),
  modelA: recipeModelSchema,
  modelB: recipeModelSchema,
  modelC: recipeModelSchema.optional(),
  multiplier: z.number(),
});

const trainingDetailsBaseModelCustom = z
  .string()
  .refine((value) => /^civitai:\d+@\d+$/.test(value ?? '') || isAir(value ?? ''));
export type TrainingDetailsBaseModelCustom = z.infer<typeof trainingDetailsBaseModelCustom>;

export const trainingDetailsBaseModels15 = ['sd_1_5', 'anime', 'semi', 'realistic'] as const;
export const trainingDetailsBaseModelsXL = ['sdxl', 'pony', 'illustrious'] as const;
// export const trainingDetailsBaseModels35 = ['sd3_medium', 'sd3_large'] as const;
export const trainingDetailsBaseModelsFlux = ['flux_dev'] as const;
export const trainingDetailsBaseModelsFlux2 = ['flux2_dev'] as const;
// export const trainingDetailsBaseModelsFlux2Edit = ['flux2_dev_edit'] as const; // Disabled for now
export const trainingDetailsBaseModelsHunyuan = ['hy_720_fp8'] as const;
export const trainingDetailsBaseModelsWan = [
  'wan_2_1_i2v_14b_720p',
  'wan_2_1_t2v_14b',
  'wan_2_2_t2v_a14b',
] as const;
export const trainingDetailsBaseModelsChroma = ['chroma'] as const;
export const trainingDetailsBaseModelsQwen = ['qwen_image'] as const;
export const trainingDetailsBaseModelsZImage = ['zimageturbo', 'zimagebase'] as const;
export const trainingDetailsBaseModelsFlux2Klein = ['flux2klein_4b', 'flux2klein_9b'] as const;
export const trainingDetailsBaseModelsLtx2 = ['ltx2'] as const;
export const trainingDetailsBaseModelsLtx23 = ['ltx23'] as const;
export const trainingDetailsBaseModelsLtx25 = ['ltx25'] as const;
export const trainingDetailsBaseModelsMiniMaxH3 = ['minimaxh3'] as const;
export const trainingDetailsBaseModelsMiniMaxH3Image = ['minimaxh3image'] as const;
export const trainingDetailsBaseModelsErnie = ['ernie'] as const;
export const trainingDetailsBaseModelsHiDreamO1 = ['hidream_o1'] as const;
export const trainingDetailsBaseModelsQwen21 = ['qwen21'] as const;
export const trainingDetailsBaseModelsFibo2 = ['fibo2'] as const;
export const trainingDetailsBaseModelsMing = ['ming'] as const;
export const trainingDetailsBaseModelsYue2 = ['yue2'] as const;
export const trainingDetailsBaseModelsAnima = ['anima'] as const;
export const trainingDetailsBaseModelsBoogu = ['boogu'] as const;
export const trainingDetailsBaseModelsKrea2 = ['krea2'] as const;
export const trainingDetailsBaseModelsMageFlow = ['mageflow'] as const;
export const trainingDetailsBaseModelsIdeogram4 = ['ideogram4'] as const;
export const trainingDetailsBaseModelsMossImage = ['mossimage_base', 'mossimage_sft'] as const;
export const trainingDetailsBaseModelsFlux3Klein = ['flux3klein'] as const;
export const trainingDetailsBaseModelsNoobAI = ['noobai_eps', 'noobai_vpred'] as const;
export const trainingDetailsBaseModelsAcestep15 = ['acestep_15'] as const;
export const trainingDetailsBaseModelsAcestep15Xl = [
  'acestep_15_xl_base',
  'acestep_15_xl_sft',
] as const;

const trainingDetailsBaseModelsImage = [
  ...trainingDetailsBaseModels15,
  ...trainingDetailsBaseModelsXL,
  // ...trainingDetailsBaseModels35,
  ...trainingDetailsBaseModelsFlux,
  ...trainingDetailsBaseModelsFlux2,
  ...trainingDetailsBaseModelsFlux2Klein,
  ...trainingDetailsBaseModelsChroma,
  ...trainingDetailsBaseModelsQwen,
  ...trainingDetailsBaseModelsZImage,
  ...trainingDetailsBaseModelsErnie,
  ...trainingDetailsBaseModelsHiDreamO1,
  ...trainingDetailsBaseModelsAnima,
  ...trainingDetailsBaseModelsMing,
  ...trainingDetailsBaseModelsQwen21,
  ...trainingDetailsBaseModelsFibo2,
  ...trainingDetailsBaseModelsBoogu,
  ...trainingDetailsBaseModelsKrea2,
  ...trainingDetailsBaseModelsMageFlow,
  ...trainingDetailsBaseModelsIdeogram4,
  ...trainingDetailsBaseModelsMossImage,
  ...trainingDetailsBaseModelsFlux3Klein,
  ...trainingDetailsBaseModelsNoobAI,
  ...trainingDetailsBaseModelsMiniMaxH3Image,
] as const;
const trainingDetailsBaseModelsVideo = [
  ...trainingDetailsBaseModelsHunyuan,
  ...trainingDetailsBaseModelsWan,
  ...trainingDetailsBaseModelsLtx2,
  ...trainingDetailsBaseModelsLtx23,
  ...trainingDetailsBaseModelsLtx25,
  ...trainingDetailsBaseModelsMiniMaxH3,
] as const;
const trainingDetailsBaseModelsAudio = [
  ...trainingDetailsBaseModelsAcestep15,
  ...trainingDetailsBaseModelsYue2,
  ...trainingDetailsBaseModelsAcestep15Xl,
] as const;

const trainingDetailsBaseModels = [
  ...trainingDetailsBaseModelsImage,
  ...trainingDetailsBaseModelsVideo,
  ...trainingDetailsBaseModelsAudio,
] as const;

export type TrainingDetailsBaseModelList = (typeof trainingDetailsBaseModels)[number];
export type TrainingDetailsBaseModel =
  | TrainingDetailsBaseModelList
  | TrainingDetailsBaseModelCustom;

export const baseModelToTraningDetailsBaseModelMap: Partial<
  Record<string, TrainingDetailsBaseModelList>
> = {
  'Wan Video 14B i2v 720p': 'wan_2_1_i2v_14b_720p',
  'Wan Video 14B i2v 480p': 'wan_2_1_i2v_14b_720p',
  'Wan Video 14B t2v': 'wan_2_1_t2v_14b',
  'Wan Video 2.2 T2V-A14B': 'wan_2_2_t2v_a14b',
};

// Kohya-style training parameters (used by frontend and as legacy format)
export const trainingDetailsParams = z.object({
  ...aiToolkitOptionSchema.shape,
  unetLR: z.number(),
  textEncoderLR: z.number(),
  optimizerType: z.enum(optimizerTypes),
  networkDim: z.number(),
  networkAlpha: z.number(),
  lrScheduler: z.enum(lrSchedulerTypes),
  maxTrainEpochs: z.number(),
  numRepeats: z.number(),
  resolution: z.number(),
  loraType: z.enum(loraTypes),
  enableBucket: z.boolean(),
  keepTokens: z.number(),
  clipSkip: z.number().optional(),
  flipAugmentation: z.boolean().optional(),
  noiseOffset: z.number().optional(),
  lrSchedulerNumCycles: z.number(),
  trainBatchSize: z.number(),
  minSnrGamma: z.number(),
  optimizerArgs: z.string().optional(),
  shuffleCaption: z.boolean(),
  targetSteps: z.number(),
  engine: z.enum(engineTypes).optional().default('kohya'),
  // Steps-based pricing (AI Toolkit) — sample generation + continue-training inputs.
  // Stored on the UI/Kohya-shaped run params so they round-trip through the store,
  // then mapped into the AI Toolkit payload at submit/whatif time.
  sampleCfgScale: z.number().optional(),
  sampleStrength: z.number().optional(),
  /** AIR of a previously-trained LoRA to continue training from ("train further"). */
  continueFrom: z.string().optional(),
  // "Save every N steps" — the UI knob that derives `maxTrainEpochs` (saved checkpoints)
  // as round(targetSteps / saveEvery). UI-only; we send the derived `epochs`, never this.
  saveEvery: z.number().int().min(1).optional(),
});
export type TrainingDetailsParams = z.infer<typeof trainingDetailsParams>;

// AI Toolkit training parameters (alternate format for database storage)
export const aiToolkitTrainingDetailsParams = z.object({
  ...aiToolkitOptionSchema.shape,
  engine: z.literal('ai-toolkit'),
  ecosystem: z.string(),
  modelVariant: z.string().optional(),
  // Steps-based pricing: `steps` is the primary length knob (drives pricing);
  // `epochs` is the number of saved checkpoints. `epochs`-only (no `steps`) keeps
  // the legacy flat per-epoch pricing for back-compat.
  epochs: z.number().int().min(1).optional(),
  steps: z.number().int().min(1).optional(),
  batchSize: z.number().int().min(1).optional(),
  sampleCfgScale: z.number().optional(),
  sampleStrength: z.number().optional(),
  /** AIR of a previously-trained LoRA to continue training from. */
  continueFrom: z.string().optional(),
  resolution: z.number().nullable(),
  lr: z.number(),
  textEncoderLr: z.number().nullable(),
  trainTextEncoder: z.boolean(),
  lrScheduler: z.enum(aiToolkitLrSchedulerTypes),
  optimizerType: z.enum(aiToolkitOptimizerTypes),
  networkDim: z.number().nullable(),
  networkAlpha: z.number().nullable(),
  noiseOffset: z.number().nullable(),
  minSnrGamma: z.number().nullable(),
  flipAugmentation: z.boolean(),
  shuffleTokens: z.boolean(),
  keepTokens: z.number(),
  numRepeats: z.number().optional(),
  maxTrainEpochs: z.number().nullable().optional(),
});

export const studioKohyaTrainingDetailsParams = trainingDetailsParams.extend({
  engine: z.literal('kohya'),
  optimizerType: z.enum([...optimizerTypes, 'AdamW', 'AdamW8bit', 'Lion', 'Lion8bit']),
  lrScheduler: z.enum([...lrSchedulerTypes, 'constant_with_warmup', 'polynomial']),
  seed: z.number().int().optional(),
  fp8Base: z.boolean().optional(),
  blocksToSwap: z.number().int().optional(),
  vParameterization: z.boolean().optional(),
  zeroTerminalSnr: z.boolean().optional(),
});

// Union type for database storage - supports both formats
export const trainingDetailsParamsUnion = z.discriminatedUnion('engine', [
  trainingDetailsParams.extend({
    engine: z.enum(['rapid', 'flux2-dev', 'flux2-dev-edit', 'musubi'] as const),
  }),
  aiToolkitTrainingDetailsParams,
  studioKohyaTrainingDetailsParams,
]);
export type TrainingDetailsParamsUnion = z.infer<typeof trainingDetailsParamsUnion>;

// Per-prompt overrides for ACE-Step audio training samples. Index-aligned with
// `samplePrompts`. Fields the SDK accepts as nullable are stored optional here;
// we coerce to null in the orchestrator dispatch as needed. Bounds mirror the UI
// inputs in TrainingSubmitAdvancedSettings so API callers and persisted data
// can't bypass them.
export const audioSampleOverrideSchema = z.object({
  lyrics: z.string().max(10000).optional(),
  duration: z.number().min(1).max(360).optional(),
  bpm: z.number().min(20).max(300).optional(),
  timeSignature: z.string().max(16).optional(),
  language: z.string().max(64).optional(),
  key: z.string().max(64).optional(),
  instrumentalWeight: z.number().min(0).max(1).optional(),
  vocalWeight: z.number().min(0).max(1).optional(),
  steps: z.number().int().min(1).max(200).optional(),
  cfg: z.number().min(0).max(20).optional(),
});
export const yue2SampleOverrideSchema = audioSampleOverrideSchema
  .pick({ lyrics: true, duration: true, steps: true })
  .extend({ steps: z.number().int().min(1).max(100).optional() });

export type AudioSampleOverrideSchema = z.infer<typeof audioSampleOverrideSchema>;

export type TrainingDetailsObj = z.infer<typeof trainingDetailsObj>;
export const trainingDetailsObj = z.object({
  baseModel: z
    .union([z.enum(trainingDetailsBaseModels), trainingDetailsBaseModelCustom])
    .optional(), // nb: this is not optional when submitting
  baseModelType: z.enum(trainingBaseModelType).optional(),
  type: z.enum(constants.trainingModelTypes),
  mediaType: z.enum(constants.trainingMediaTypes).optional().default('image'),
  // triggerWord: z.string().optional(),
  params: trainingDetailsParamsUnion.optional(), // Support both Kohya and AI Toolkit formats
  samplePrompts: z.array(z.string()).optional(),
  samplesOverrides: z.array(audioSampleOverrideSchema).optional(),
  negativePrompt: z.string().optional(),
  staging: z.boolean().optional(),
  highPriority: z.boolean().optional(),
  // "Train Further": which epoch this version continues training from. The orchestrator
  // payload only needs params.continueFrom (an orchestrator-sourced AIR for the epoch's
  // LoRA, same as generation uses); this object exists so the UI can clearly label the
  // source epoch, and it survives reloads (the in-memory training store does not).
  continueFromEpoch: z
    .object({
      air: z.string(),
      // Not `.nonnegative()`: an epoch the orchestrator never numbered is stored as -1, and
      // "Train Further" sends that value straight back. The service clamps it instead.
      epochNumber: z.number().int(),
      sourceModelVersionId: z.number(),
      sourceVersionName: z.string().optional(),
    })
    .optional(),
});

// Every key, not only the selectable ones: deprecated models must stay editable, and hidden ones
// are moderator-only in the UI but legitimate on the wire.
const baseModelSchema = z.string().refine((value) => isKnownBaseModel(value), {
  error: (issue) => `Unknown base model: ${issue.input}`,
});

export const modelVersionUpsertSchema = z.object({
  id: z.coerce.number().optional(),
  name: z.string().min(1, 'Name cannot be empty.'),
  baseModel: baseModelSchema,
  baseModelType: z.enum(constants.baseModelTypes).nullish(),
  description: getSanitizedStringSchema({
    allowTables: true,
    allowedTags: ['div', 'strong', 'p', 'em', 'u', 's', 'a', 'br', 'ul', 'ol', 'li', 'code', 'pre'],
    stripEmpty: true,
  }).nullish(),
  steps: z.coerce.number().min(0).nullish(),
  epochs: z.coerce.number().min(0).max(100000).nullish(),
  images: z
    .array(imageInputSchema)
    .min(1, 'At least one example image must be uploaded')
    .max(20, 'You can only upload up to 20 images'),
  trainedWords: z.array(z.string()),
  trainingStatus: z.enum(TrainingStatus).optional(),
  trainingDetails: trainingDetailsObj.optional(),
  files: z.array(modelFileSchema),
  // recipe: z.array(recipeSchema).optional(),
});

// A cleared number input submits '', which `z.coerce.number()` would read as 0.
const blankToUndefined = (value: unknown) => (value === '' || value === null ? undefined : value);
const rangeNumber = z.preprocess(blankToUndefined, z.coerce.number());

/** A recommended value and the advisory band around it; the generator paints the band on the slider. */
export const recommendedRangeSchema = z
  .object({ min: rangeNumber, max: rangeNumber, default: rangeNumber })
  .refine((r) => r.min <= r.max, { error: 'Min must not exceed max', path: ['min'] })
  .refine((r) => r.min <= r.default && r.default <= r.max, {
    error: 'Default must be within min and max',
    path: ['default'],
  });

/**
 * A turbo LoRA's band as the release before sampling modes reads it. A save of a turbo LoRA
 * rewrites it beside `samplingMode` (`writeSamplingModeSettings`).
 */
export const turboSettingsSchema = z.object({
  steps: recommendedRangeSchema,
  cfgScale: recommendedRangeSchema,
});

const isBlankRange = (value: unknown) =>
  !!value &&
  typeof value === 'object' &&
  Object.values(value).every((v) => blankToUndefined(v) === undefined);
const optionalRangeSchema = z
  .preprocess(
    (value) => (isBlankRange(value) ? undefined : value),
    recommendedRangeSchema.optional()
  )
  .optional();

/** A sampling mode LoRA's own band; a band left empty is the mode's. */
export const loraSamplingSchema = z.object({
  steps: optionalRangeSchema,
  cfgScale: optionalRangeSchema,
});

export { TURBO_VARIANT_MODEL_TYPES };

export type RecommendedSettingsSchema = z.infer<typeof recommendedSettingsSchema>;
export const recommendedSettingsSchema = z.object({
  minStrength: z.coerce.number().nullish(),
  maxStrength: z.coerce.number().nullish(),
  strength: z.coerce.number().nullish(),
  /** The sampling mode this LoRA switches its checkpoint to; refused where the base model has none. */
  samplingMode: z.enum(samplingModes).nullish(),
  sampling: loraSamplingSchema.nullish(),
  turbo: turboSettingsSchema.nullish(),
  /**
   * A checkpoint's Turbo LoRA, which only the release before sampling modes reads. Accepted so a
   * save keeps it for a rollback.
   */
  generation: z
    .object({
      turboLora: z
        .object({
          id: z.number().int().positive(),
          strength: z.coerce
            .number()
            .min(LORA_STRENGTH_BOUNDS.min)
            .max(LORA_STRENGTH_BOUNDS.max)
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

export const linkedComponentSettingsSchema = z.object({
  isLinkedComponent: z.literal(true),
  componentType: z.enum(constants.modelFileComponentTypes),
  fileId: z.number(),
  modelId: z.number(),
  modelName: z.string(),
  versionName: z.string(),
  fileName: z.string(),
  isRequired: z.boolean().optional(),
});

export type LinkedComponentSettings = z.infer<typeof linkedComponentSettingsSchema>;

/** Union type for casting the RecommendedResource.settings JSON field from DB reads */
export type RecommendedResourceSettings = RecommendedSettingsSchema | LinkedComponentSettings;

export const setLinkedComponentsSchema = z.object({
  id: z.number(), // modelVersionId
  components: z.array(
    z.object({
      id: z.number().optional(), // RecommendedResource.id for existing entries
      resourceId: z.number(), // target ModelVersion ID
      settings: linkedComponentSettingsSchema,
    })
  ),
});

export type SetLinkedComponentsInput = z.infer<typeof setLinkedComponentsSchema>;

export const addLinkedComponentSchema = z.object({
  id: z.number(), // source model version ID (named `id` for the ownership middleware)
  targetVersionId: z.number(), // linked resource's version ID
  targetFileId: z.number().optional(), // explicit file to link; falls back to auto-picking the primary
  replaceFileId: z.number().optional(), // redundant file on the source version to delete after linking
  componentType: z.enum(constants.modelFileComponentTypes),
  modelId: z.number(),
  modelName: z.string(),
  versionName: z.string(),
  isRequired: z.boolean().optional().default(true),
});
export type AddLinkedComponentInput = z.infer<typeof addLinkedComponentSchema>;

export const linkOfficialFileByHashSchema = z.object({
  id: z.number(), // host version being edited; caller must own it
  sha256: z.string().min(1),
});
export type LinkOfficialFileByHashInput = z.infer<typeof linkOfficialFileByHashSchema>;

export type RecommendedResourceSchema = z.infer<typeof recommendedResourceSchema>;
const recommendedResourceSchema = z.object({
  id: z.number().optional(),
  resourceId: z.number(),
  settings: recommendedSettingsSchema.optional(),
});

export type ModelVersionUpsertInput = z.infer<typeof modelVersionUpsertSchema2>;

// Single-sourced in @civitai/buzz (the shared licensing-fee module); re-exported here for existing importers.
export { MAX_LICENSING_FEE };

// Paid-access write boundary — the zod contract the client sends (mirrors the @civitai/buzz domain
// types). `terms` is bundle semantics: buying `download` grants generation too; `generation`
// describes how non-buyers may generate.
const downloadGrantSchema = z.object({ price: z.number().min(100).max(MAX_DONATION_GOAL) });
const generationGrantSchema = z.union([
  z.object({ free: z.literal(true) }),
  // `price` optional → falls back to the download price; `trialLimit` = free test generations.
  // trialLimit must be an integer: mini/[id].ts CASTs it to int in raw SQL, which hard-errors (500)
  // on a fractional value rather than rounding.
  z.object({
    price: z.number().min(50).optional(),
    trialLimit: z.number().int().min(0).max(1000).optional(),
  }),
]);
export const modelVersionTermsSchema = z.object({
  download: downloadGrantSchema.optional(),
  generation: generationGrantSchema.optional(),
  acceptsBlueBuzz: z.boolean().optional(),
});

export type ModelVersionPaidAccessInputSchema = z.infer<typeof modelVersionPaidAccessInputSchema>;
export const modelVersionPaidAccessInputSchema = z.object({
  // permanent = never-expiring gate (CP-member-only, enforced at the write endpoint). timeframeDays
  // is the pre-publish window; 0 (and not permanent) means "configured but ungated" → gate cleared.
  permanent: z.boolean().optional(),
  timeframeDays: z.number().min(0).optional(),
  terms: modelVersionTermsSchema,
});

export const donationGoalInputSchema = z.object({
  amount: z.number().min(MIN_DONATION_GOAL).max(MAX_DONATION_GOAL),
});

// Read DTO for a model version's gate — the single shape the version is loaded with (getById /
// getModel) and the form initializes from. NOT the write-input shape (that's the schemas above).
export type ModelVersionPaidAccessDto = {
  endsAt: Date | null;
  timeframeDays: number | null;
  /** Already discounted when a sale is live — `sale.listTerms` carries what it was before. */
  terms: ModelVersionTerms;
  /**
   * Present only while a sale is actually discounting this viewer's price. `listTerms` is the
   * pre-sale price so the UI can strike it through; `endsAt` is what a countdown reads.
   */
  sale: {
    listTerms: ModelVersionTerms;
    /** What a buyer is quoted, so an owner can be shown it without recomputing the discount. */
    buyerTerms: ModelVersionTerms;
    endsAt: Date;
    discountType: 'Fixed' | 'Percent';
    discountAmount: number;
  } | null;
};

// Narrow input for editing only a version's paid access (e.g. from the creator studio) without
// round-tripping the whole version. `id` is named for the `isOwnerOrModerator` middleware; a null
// `paidAccess` clears the gate.
/**
 * The creator's affirmation that they hold the rights to monetize this version. Optional at the
 * boundary because most writes don't monetize (publishing, moderation, metadata edits) and a version
 * already carrying an affirmation never needs a second one — the service decides when it's required
 * (see resolveRightsAffirmation) and records it on ModelVersion.meta.rightsAffirmation.
 */
const rightsAffirmedSchema = z.boolean().optional();

export type UpdateModelVersionPaidAccessInput = z.infer<typeof updateModelVersionPaidAccessSchema>;
export const updateModelVersionPaidAccessSchema = z.object({
  id: z.number(),
  paidAccess: modelVersionPaidAccessInputSchema.nullish(),
  donationGoal: donationGoalInputSchema.nullish(),
  rightsAffirmed: rightsAffirmedSchema,
});

/** A version description's sanitizer, shared by the save schema and anything else that writes one. */
export const MODEL_VERSION_DESCRIPTION_SANITIZE: santizeHtmlOptions = {
  allowTables: true,
  // `div` is the blurb wrapper and is already in this narrowed list; `data-id` on it comes from
  // the app-wide attribute defaults. `span` is here for what goes INSIDE a blurb — the colour
  // span, and mentions. `allowBlurbs` is an attribute STRIP toggle, not a tag admission, so it
  // cannot admit either tag on its own: drop one and the markup is stripped at save,
  // `expandBlurbs` sees plain text, and the control renders and silently does nothing on this
  // surface alone.
  allowedTags: [
    'div',
    'strong',
    'p',
    'em',
    'u',
    's',
    'a',
    'br',
    'ul',
    'ol',
    'li',
    'code',
    'pre',
    'span',
  ],
  // Admitting `span` re-opens what this surface used to strip outright, so its attributes are
  // narrowed to the three a blurb needs. That closes `class` and `data-label`.
  // `data-type` + `data-id` are exactly what a mention carries, so a mention span survives here
  // and gets a real hover card. Parity with every other rich-text surface, not a new exposure.
  // `style` is admitted for a blurb's text colour and bounded by `allowedStyles` below to the
  // `color` property alone, narrower than the app-wide SPAN_ALLOWED_STYLES. Without it a blurb's
  // color is stripped here and nowhere else, which is the silent per-surface divergence this
  // whole paragraph exists to prevent.
  allowedAttributes: {
    ...DEFAULT_ALLOWED_ATTRIBUTES,
    span: ['data-type', 'data-id', 'style'],
  },
  allowedStyles: { span: { color: CSS_COLOR } },
  stripEmpty: true,
  allowBlurbs: true,
};

export const modelVersionUpsertSchema2 = z.object({
  modelId: z.number(),
  id: z.number().optional(),
  name: z.string().trim().min(1, 'Name cannot be empty.'),
  baseModel: baseModelSchema,
  baseModelType: z.enum(constants.baseModelTypes).nullish(),
  description: getSanitizedStringSchema(MODEL_VERSION_DESCRIPTION_SANITIZE).nullish(),
  steps: z.number().min(0).nullish(),
  epochs: z.number().min(0).max(100000).nullish(),
  clipSkip: z.number().min(1).max(12).nullish(),
  trainedWords: z.array(z.string()).optional(),
  trainingStatus: z.enum(TrainingStatus).nullish(),
  trainingDetails: trainingDetailsObj.nullish(),
  status: z.enum(ModelStatus).optional(),
  requireAuth: z.boolean().optional(),
  monetization: z
    .object({
      id: z.number().nullish(),
      type: z.enum(ModelVersionMonetizationType).nullish(),
      unitAmount: z.number().nullish(),
      sponsorshipSettings: z
        .object({
          type: z.enum(ModelVersionSponsorshipSettingsType),
          unitAmount: z.number().min(0),
        })
        .nullish(),
    })
    .nullish(),
  settings: recommendedSettingsSchema.nullish(),
  recommendedResources: z.array(recommendedResourceSchema).optional(),
  templateId: z.number().optional(),
  bountyId: z.number().optional(),
  paidAccess: modelVersionPaidAccessInputSchema.nullish(),
  donationGoal: donationGoalInputSchema.nullish(),
  rightsAffirmed: rightsAffirmedSchema,
  /** The creator's attestation for base models that require one; see base-model-attestation.constants. */
  baseModelAttested: z.boolean().optional(),
  earlyAccessGoalConfig: z
    .object({
      unitAmount: z.number(),
    })
    .nullish(),
  uploadType: z.enum(ModelUploadType).optional(),
  usageControl: z.enum(ModelUsageControl).optional(),
  // Ceiling only — the real limit is the creator's per-tier cap, asserted server-side against the
  // version's media type. Video allows 5x, so the schema has to admit the highest of the two.
  licensingFee: z.number().min(0).max(maxLicensingFeeCeiling('video')).multipleOf(0.01).nullish(),
  licensingFeeType: z.enum(LicensingFeeType).nullish(),
  licensingFeeSettlementCurrency: z.enum(LicensingFeeSettlementCurrency).nullish(),
  // Inherit another version's licensing fee (a LicensingRoot for this baseModel).
  // Null falls back to the (baseModel, modelType) rule.
  licensingSourceVersionId: z.number().nullish(),
  // Creator Controls: per-version metric privacy (merged into ModelVersion.meta).
  meta: z
    .object({
      hideBuzz: z.boolean().nullish(),
      hideDownloads: z.boolean().nullish(),
      hideGenerations: z.boolean().nullish(),
      metricVisibility: metricVisibilityChoicesSchema.optional(),
    })
    .transform(({ metricVisibility, ...val }) =>
      metricVisibility ? { ...val, ...metricVisibilityMetaFromChoices(metricVisibility) } : val
    )
    .optional(),
});

export type GetModelVersionSchema = z.infer<typeof getModelVersionSchema>;
export const getModelVersionSchema = z.object({
  id: z.number(),
  withFiles: z.boolean().optional(),
});

/**
 * Why the upsert handler cleared a submitted `licensingSourceVersionId`. A union rather than a string
 * because it is written straight into the audit's `reason` column: a typo in a free-form string reaches
 * a moderator's change history with nothing on the way to catch it.
 */
export type LicensingSourceRejection =
  | 'not-a-root'
  | 'base-model-mismatch'
  | 'model-not-found'
  | 'model-type-mismatch'
  | 'restricted-root';

export type GetLicensingRootsSchema = z.infer<typeof getLicensingRootsSchema>;
export const getLicensingRootsSchema = z.object({
  baseModel: z.string(),
  modelType: z.enum(ModelType).optional(),
});

export type UpsertExplorationPromptInput = z.infer<typeof upsertExplorationPromptSchema>;
export const upsertExplorationPromptSchema = z.object({
  // This is the modelVersionId
  id: z.number(),
  // Including modelId to confirm ownership
  modelId: z.number().optional(),
  name: z.string().trim().min(1, 'Name cannot be empty.'),
  prompt: z.string().trim().min(1, 'Prompt cannot be empty.'),
  index: z.number().optional(),
});

export type DeleteExplorationPromptInput = z.infer<typeof deleteExplorationPromptSchema>;
export const deleteExplorationPromptSchema = z.object({
  id: z.number(),
  modelId: z.number().optional(),
  name: z.string().trim().min(1, 'Name cannot be empty.'),
});

export type GenerationAlias = { versionId: number; strength?: number };

export type ModelVersionMeta = ModelMeta & {
  picFinderModelId?: number;
  earlyAccessDownloadData?: { date: string; downloads: number }[];
  generationImagesCount?: { date: string; generations: number }[];
  hadEarlyAccessPurchase?: boolean;
  /**
   * When set, opening this version in the generator loads the target version's
   * resource instead of this one (a 1:1 redirect). The cover version derives
   * its `canGenerate` from the target, so the Create button hides on its own if
   * the target is deleted/unpublished/uncovered (fail-closed).
   */
  generationAlias?: GenerationAlias;
  /** Recorded the first time this version was monetized. See resolveRightsAffirmation. */
  rightsAffirmation?: RightsAffirmation;
  baseModelAttestation?: BaseModelAttestation;
  /** The creator's choice in Edit showcase; null or unset is automatic. */
  showcaseOpensOn?: ShowcaseOpensOn | null;
};

export type PublishVersionInput = z.infer<typeof publishVersionSchema>;
export const publishVersionSchema = z.object({
  id: z.number(),
  publishedAt: z.date().optional(),
});

export type GetModelVersionByModelTypeProps = z.infer<typeof getModelVersionByModelTypeSchema>;
export const getModelVersionByModelTypeSchema = z.object({
  type: z.enum(ModelType),
  query: z.string().optional(),
  baseModel: z.string().optional(),
  take: z.number().default(100),
});

export type ImageModelVersionDetail = z.infer<typeof imageModelVersionDetailSchema>;
export type CharacterModelVersionDetail = z.infer<typeof characterModelVersionDetailSchema>;
export type TextModelVersionDetail = z.infer<typeof textModelVersionDetailSchema>;
export type AudioModelVersionDetail = z.infer<typeof audioModelVersionDetailSchema>;

export const imageModelVersionDetailSchema = z.object({
  trainedWords: z.string().array().default([]),
  steps: z.number().optional(),
  epochs: z.number().optional(),
  baseModel: z.string(),
  //modelversion recommendations
  clipSkip: z.number().optional(),
});
export const characterModelVersionDetailSchema = z.object({});
export const textModelVersionDetailSchema = z.object({});
export const audioModelVersionDetailSchema = z.object({});

export type EarlyAccessModelVersionsOnTimeframeSchema = z.infer<
  typeof earlyAccessModelVersionsOnTimeframeSchema
>;
export const earlyAccessModelVersionsOnTimeframeSchema = z.object({
  timeframe: z.number().optional(),
});

export type ModelVersionsGeneratedImagesOnTimeframeSchema = z.infer<
  typeof modelVersionsGeneratedImagesOnTimeframeSchema
>;
export const modelVersionsGeneratedImagesOnTimeframeSchema = z.object({
  timeframe: z.number().optional(),
});

export type ModelVersionEarlyAccessPurchase = z.infer<typeof modelVersionEarlyAccessPurchase>;
export const modelVersionEarlyAccessPurchase = z.object({
  modelVersionId: z.number(),
  type: z.enum(['download', 'generation']),
  // A boolean, not a currency: the buyer may only choose BETWEEN blue and their domain currency, and
  // naming the currency outright would let a client ask a green-domain purchase to spend yellow.
  payWithBlue: z.boolean().optional(),
});

export type GetModelVersionsByIdsInput = z.infer<typeof getModelVersionsByIdsInput>;
export const getModelVersionsByIdsInput = z.object({
  ids: z.array(z.number()).max(50),
});

export type MergeVersionsInput = z.infer<typeof mergeVersionsSchema>;
export const mergeVersionsSchema = z.object({
  modelId: z.number(),
  targetVersionId: z.number(),
  sourceVersionIds: z.array(z.number()).min(1),
  fileTypeMappings: z
    .array(
      z.object({
        fileId: z.number(),
        type: z.enum(constants.modelFileTypes).optional(),
        metadata: z
          .object({
            fp: z.string().max(64).nullish(),
            size: z.enum(constants.modelFileSizes).nullish(),
            format: z.enum(constants.modelFileFormats).nullish(),
            quantType: z.string().max(64).nullish(),
            isRequired: z.boolean().nullish(),
          })
          .optional(),
      })
    )
    .optional(),
  appendDescriptions: z.boolean().default(false),
});

export type RevokeUserEarlyAccessInput = z.infer<typeof revokeUserEarlyAccessSchema>;
export const revokeUserEarlyAccessSchema = z.object({
  userId: z.number().int().positive(),
  modelVersionId: z.number().int().positive(),
  reason: z.string().trim().min(1).max(500),
});

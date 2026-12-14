import { Flags } from './flags';

/**
 * Model Version Flags — Bitwise opt-out / behavior flags stored on `ModelVersion.flags`.
 *
 * Each flag is a power of 2 so they can be combined with bitwise OR.
 * Use `Flags.hasFlag(modelVersion.flags, ModelVersionFlag.GenerationDisabled)` to check.
 *
 * Bit 0 (value 1) is retired — it held DisablePayout, which duplicated `licensingFee`.
 * Do not reuse it without checking that no `ModelVersion.flags` row still carries it.
 */
export const ModelVersionFlag = {
  None: 0,

  /**
   * This version is blocked from the on-site generator — a moderator override on
   * top of generation coverage. Read per-row via `isGenerationDisabled` to gate
   * `canGenerate`. Moderator-controlled (reuses the retired LicensingRoot bit).
   *
   * NOTE: the value (2) is also hardcoded in the event-engine-common model feed,
   * which can't import from this repo. Changing this bit means changing it there.
   */
  GenerationDisabled: 1 << 1, // 2

  /** This version is not a derivative of a licensing root — so the version form doesn't require or auto-select a "fine-tuned from" parent for it (e.g. an ecosystem's API-only official checkpoints). It can still set its own licensing fee. Moderator-controlled. */
  NotDerivative: 1 << 2, // 4

  /** Generation nodes must keep at least one copy of this version's files; surfaced to the orchestrator as `evictable: false` on the mini endpoint. Moderator-controlled. */
  NotEvictable: 1 << 3, // 8

  /** Generating with this version adds no additional-resource fee (speed LoRAs such as LCM or Lightning); surfaced to the orchestrator as `additionalResourceCharge: false` on the mini endpoint. Moderator-controlled. */
  NoAdditionalResourceFee: 1 << 4, // 16

  /** A partner, not Civitai, runs generations with this version. Moderator-controlled. */
  PartnerService: 1 << 5, // 32

  /** The partner running this version may use prompts and results to improve its models. Only meaningful alongside PartnerService. Moderator-controlled. */
  PartnerTrains: 1 << 6, // 64

  /** Only Civitai's generation service may fetch this version's files: moderators and the owner
   *  are refused at every user-facing download path (the CSAM report archiver's server-side fetch
   *  is the one exemption), and the version still generates. For unreleased partner weights.
   *  Moderator-controlled. */
  WeightsLocked: 1 << 7, // 128
} as const;

export type ModelVersionFlagValue = (typeof ModelVersionFlag)[keyof typeof ModelVersionFlag];

/**
 * Display label for every flag. Phrased as STATE ("Payouts disabled"), not as an
 * action ("Disable payouts"), because these render as status badges. Every flag
 * in `ModelVersionFlag` must have an entry — a new flag without one is invisible
 * wherever flags are rendered generically.
 */
export const modelVersionFlagLabels: Record<number, string> = {
  [ModelVersionFlag.GenerationDisabled]: 'Generation blocked',
  [ModelVersionFlag.NotDerivative]: 'Not a derivative',
  [ModelVersionFlag.NotEvictable]: 'Not evictable',
  [ModelVersionFlag.NoAdditionalResourceFee]: 'No additional resource fee',
  [ModelVersionFlag.PartnerService]: 'Partner service',
  [ModelVersionFlag.PartnerTrains]: 'Partner trains',
  [ModelVersionFlag.WeightsLocked]: 'Weights locked',
};

/**
 * Expand a `flags` value into its display labels, in bit order. Unknown bits
 * (set in the DB but absent from the label map) are skipped rather than shown raw.
 */
export const getModelVersionFlagLabels = (flags: number): string[] =>
  Flags.instanceToArray(flags)
    .map((flag) => modelVersionFlagLabels[flag])
    .filter((label): label is string => !!label);

/**
 * Whether a version is blocked from the on-site generator (moderator override on
 * top of generation coverage). The single place the GenerationDisabled bit is read
 * — negate for "available for generation".
 */
export const isGenerationDisabled = (flags: number) =>
  Flags.hasFlag(flags, ModelVersionFlag.GenerationDisabled);

export const isEvictable = (flags: number) => !Flags.hasFlag(flags, ModelVersionFlag.NotEvictable);

export const isWeightsLocked = (flags: number) =>
  Flags.hasFlag(flags, ModelVersionFlag.WeightsLocked);

export const isAdditionalResourceFeeWaived = (flags: number) =>
  Flags.hasFlag(flags, ModelVersionFlag.NoAdditionalResourceFee);

export type PartnerDisclosure = { partnerService: boolean; partnerTrains: boolean };

export const getPartnerDisclosure = (flags: number): PartnerDisclosure => {
  const partnerService = Flags.hasFlag(flags, ModelVersionFlag.PartnerService);
  return {
    partnerService,
    partnerTrains: partnerService && Flags.hasFlag(flags, ModelVersionFlag.PartnerTrains),
  };
};

/** The public REST API's `flags` value is a stable contract: strip bits added after it shipped. */
export const toPublicApiVersionFlags = (flags: number) =>
  flags & ~(ModelVersionFlag.PartnerService | ModelVersionFlag.PartnerTrains);

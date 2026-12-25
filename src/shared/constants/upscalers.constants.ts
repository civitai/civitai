/** The upscaler used when none is picked: CivitaiOfficial's copy of Remacri, so it carries no creator fee. */
export const DEFAULT_UPSCALER = { modelId: 3022421, versionId: 3432055 } as const;
export const DEFAULT_UPSCALER_AIR = `urn:air:other:upscaler:civitai:${DEFAULT_UPSCALER.modelId}@${DEFAULT_UPSCALER.versionId}`;

export type UpscalerLimits = {
  minSourceSide?: number;
  maxSourcePixels?: number;
  /** Long side over short side. */
  maxAspectRatio?: number;
  maxScale?: number;
};

/** An upscaler offered as a quick option on the upscaler card. */
export type QuickUpscaler = {
  modelId: number;
  versionId: number;
  label: string;
  /** The orchestrator runs it by this name, on its comfy engine only; absent, by its AIR. */
  model?: string;
  limits?: UpscalerLimits;
  /** Upscales an image past `limits` instead of leaving it out. */
  fallback?: { air: string; label: string };
  /** The upscaler a form starts on, and the one a pick its limits refuse goes back to. */
  isDefault?: true;
};

const REMACRI_UPSCALER = { ...DEFAULT_UPSCALER, label: 'Remacri' } as const satisfies QuickUpscaler;

const RELAYVSR_UPSCALER = {
  modelId: 3076433,
  versionId: 3506190,
  label: 'RelayVSR',
  model: 'relayvsr',
  limits: { maxSourcePixels: 2048 * 2048 },
  fallback: { air: DEFAULT_UPSCALER_AIR, label: REMACRI_UPSCALER.label },
  isDefault: true,
} as const satisfies QuickUpscaler;

const BRIA_UPSCALER = {
  modelId: 3084770,
  versionId: 3518863,
  label: 'Bria Upscale Exact',
  model: 'bria-upscale-exact',
  limits: { minSourceSide: 256, maxSourcePixels: 2048 * 2048, maxAspectRatio: 8, maxScale: 4 },
} as const satisfies QuickUpscaler;

export const QUICK_UPSCALERS: readonly QuickUpscaler[] = [
  REMACRI_UPSCALER,
  RELAYVSR_UPSCALER,
  BRIA_UPSCALER,
];

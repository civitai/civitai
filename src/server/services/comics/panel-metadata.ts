import { PG_INT4_MAX } from '~/server/common/constants';

/**
 * The panel metadata a comic workspace read returns: a fixed set of keys, so nothing a writer adds
 * later reaches the client unreviewed.
 */

const SCALAR_KEYS = [
  'enhanceEnabled',
  'useContext',
  'referencePanelId',
  'includePreviousImage',
  'quantity',
  'blockedReason',
] as const;

const GENERATION_PARAM_KEYS = [
  'engine',
  'baseModel',
  'checkpointVersionId',
  'width',
  'height',
  'prompt',
  'negativePrompt',
] as const;

type Scalar = string | number | boolean | null;
const isScalar = (value: unknown): value is Scalar =>
  value === null || ['string', 'number', 'boolean'].includes(typeof value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export type ViewerCandidate = {
  key?: string;
  requiresUnlock?: true;
  blockedReason?: string;
  nsfwLevel: number | null;
};

type CandidateRules = {
  withKey: boolean;
  keepKey: (key: string) => boolean;
  keepLevel: (nsfwLevel: number | null) => boolean;
};

/**
 * The key a stored candidate offers, or null. A locked candidate may still hold the key of an
 * output since blocked; it never offers it. Every response that carries candidate keys takes them
 * from here.
 */
export function selectableCandidateKey(entry: unknown): string | null {
  if (typeof entry === 'string') return entry || null;
  if (!isRecord(entry) || entry.requiresUnlock) return null;
  return typeof entry.key === 'string' && entry.key ? entry.key : null;
}

function viewerCandidate(
  entry: unknown,
  { withKey, keepKey, keepLevel }: CandidateRules
): ViewerCandidate | null {
  const stored: Record<string, unknown> | null =
    typeof entry === 'string' ? { key: entry } : isRecord(entry) ? entry : null;
  if (!stored) return null;
  const nsfwLevel = typeof stored.nsfwLevel === 'number' ? stored.nsfwLevel : null;
  const key = selectableCandidateKey(entry);
  if (!key && stored.requiresUnlock) {
    return {
      requiresUnlock: true,
      blockedReason: typeof stored.blockedReason === 'string' ? stored.blockedReason : 'canUpgrade',
      nsfwLevel,
    };
  }
  if (!withKey || !key || !keepKey(key)) return { nsfwLevel };
  // A level the domain does not show keeps its slot, locked, so the picker's slots stay in place.
  if (!keepLevel(nsfwLevel))
    return { requiresUnlock: true, blockedReason: 'siteRestricted', nsfwLevel };
  return { key, nsfwLevel };
}

export const MAX_SELECTED_IMAGE_IDS = 100;

/** The valid image ids in a panel's stored `selectedImageIds`, at most `MAX_SELECTED_IMAGE_IDS`. */
export function selectedImageIdsOf(metadata: unknown): number[] {
  if (!isRecord(metadata) || !Array.isArray(metadata.selectedImageIds)) return [];
  return metadata.selectedImageIds
    .filter(
      (id): id is number =>
        Number.isInteger(id) && (id as number) > 0 && (id as number) <= PG_INT4_MAX
    )
    .slice(0, MAX_SELECTED_IMAGE_IDS);
}

/** The stored `sourceImageUrl` of a panel's metadata, in the form it was written. */
export function panelSourceImageUrl(metadata: unknown): string | null {
  return isRecord(metadata) && typeof metadata.sourceImageUrl === 'string'
    ? metadata.sourceImageUrl
    : null;
}

/**
 * `metadata` reduced to the keys the workspace reads. Unknown keys are dropped. Candidate keys go to
 * the project owner only, never for a locked candidate, and never on a panel whose image was
 * withheld (`withheld`). A key `keepCandidateKey` refuses is dropped; one whose stored level
 * `keepCandidateLevel` refuses becomes a locked slot. `sourceImageUrl` and `selectedImageIds` are
 * kept only as far as `keepSourceImage` and `keepSelectedImageId` say their images may be shown to
 * this viewer.
 */
export function viewerPanelMetadata(
  metadata: unknown,
  {
    isOwner,
    keepSourceImage,
    withheld = false,
    keepCandidateKey = () => true,
    keepCandidateLevel = () => true,
    keepSelectedImageId = () => true,
  }: {
    isOwner: boolean;
    keepSourceImage: (value: string) => boolean;
    withheld?: boolean;
    /** Whether a candidate's key may reach this viewer: false where it backs a blocked image. */
    keepCandidateKey?: (key: string) => boolean;
    /** Whether the domain shows a candidate at its stored level (null when none is stored). */
    keepCandidateLevel?: (nsfwLevel: number | null) => boolean;
    /** Whether a selected image may be shown to this viewer. */
    keepSelectedImageId?: (id: number) => boolean;
  }
): Record<string, unknown> | null {
  if (!isRecord(metadata)) return null;
  const out: Record<string, unknown> = {};
  for (const key of SCALAR_KEYS) {
    if (key in metadata && isScalar(metadata[key])) out[key] = metadata[key];
  }
  if (Array.isArray(metadata.selectedImageIds)) {
    const stored = selectedImageIdsOf(metadata);
    out.selectedImageIds = stored.filter(keepSelectedImageId);
    // An empty selection reads as "every image", so one whose images are all withheld says so.
    if (stored.length > 0 && !(out.selectedImageIds as number[]).length)
      out.selectionWithheld = true;
  }
  if (isRecord(metadata.generationParams)) {
    const params: Record<string, Scalar> = {};
    for (const key of GENERATION_PARAM_KEYS) {
      const value = metadata.generationParams[key];
      if (isScalar(value)) params[key] = value;
    }
    out.generationParams = params;
  }
  if (Array.isArray(metadata.candidateImages)) {
    out.candidateImages = metadata.candidateImages
      .map((entry) =>
        viewerCandidate(entry, {
          withKey: isOwner && !withheld,
          keepKey: keepCandidateKey,
          keepLevel: keepCandidateLevel,
        })
      )
      .filter((entry): entry is ViewerCandidate => entry !== null);
  }
  const source = panelSourceImageUrl(metadata);
  out.hasSourceImage = !!source;
  if (source && keepSourceImage(source)) out.sourceImageUrl = source;
  return out;
}

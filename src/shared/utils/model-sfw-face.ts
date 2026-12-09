import {
  nsfwBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { MODEL_NAME_MAX_LENGTH } from '~/shared/constants/model-name.constants';
import { Flags } from '~/shared/utils/flags';

export const SFW_NAME_TOO_LONG_MESSAGE = `Title must be ${MODEL_NAME_MAX_LENGTH} characters or fewer.`;
export const SFW_DESCRIPTION_MAX_LENGTH = 50_000;
export const SFW_DESCRIPTION_TOO_LONG_MESSAGE = 'Description is too long.';
/** The refusal when there is no lock to dispute: a model not marked mature, or a moderator's ruling. */
export const COM_FACE_REFUSED_EDIT_MESSAGE =
  "Your civitai.red listing can't be shown on civitai.com. We check its title, description and trigger words, not the civitai.com fields. Edit those on the civitai.red tab and save again.";
/** The refusal while the listing check's lock is on, which the owner can dispute. */
export const COM_FACE_REFUSED_MESSAGE =
  "Your civitai.red listing can't be shown on civitai.com. We check its title, description and trigger words, not the civitai.com fields. Edit those on the civitai.red tab and save again, or dispute this on the civitai.com tab if you think it's wrong.";
/** Shown on the civitai.com tab while the listing intent check's lock is on. */
export const COM_FACE_INTENT_LOCK_MESSAGE =
  "We read this model's civitai.red title, description and trigger words as made for sexual content, so it can't have a civitai.com version and its mature rating is locked. If that's wrong, dispute it and we'll take another look.";
export const COM_FACE_INTENT_DISPUTE_PENDING_MESSAGE =
  "Your dispute is being reviewed. We'll let you know when it's done.";
export const COM_FACE_CHECK_UNAVAILABLE_MESSAGE =
  "We couldn't check your civitai.red listing just now, so nothing was saved. Try again in a few minutes.";

/**
 * The owner's notice after the listing re-check removed a face, by why it was removed. A non-mature
 * model stays on .com through its images, so it only loses its .com cover; when that removal had no
 * verdict, there is nothing true to tell it.
 */
export function comFaceRemovedMessage(reason: 'detected' | 'recheck-unverified', mature: boolean) {
  if (reason === 'detected')
    return mature
      ? 'This model was taken off civitai.com because of its civitai.red title, description or trigger words. Edit them on the civitai.red tab. Once they pass our check, this notice clears and you can pick a civitai.com cover again.'
      : "We removed this model's civitai.com cover because of its civitai.red title, description or trigger words. The model is still on civitai.com. Edit them on the civitai.red tab, then you can pick a civitai.com cover again.";
  return mature
    ? "This model was taken off civitai.com because we couldn't check its civitai.red listing after your last edit. This was not a decision about your content. Pick your civitai.com cover again and save to retry the check."
    : null;
}

/** Why a saved .com cover does not list a mature model on .com. */
export type ComCoverState = 'version' | 'scanning' | 'unusable';
export const COM_COVER_NOT_LISTED_LABEL = 'Not listed on civitai.com';
export const comCoverStateMessages: Record<ComCoverState, string> = {
  version:
    'Your civitai.com cover must come from a published post on a published version of this model. Pick another cover.',
  scanning:
    'Your civitai.com cover is still being reviewed. The model is listed once review finishes.',
  unusable: "This image can't be used as a civitai.com cover. Pick another one.",
};

/**
 * Maps the conditions `updateModelNsfwLevels` puts on a .com cover to what the owner is told; null
 * when the cover counts. Any review or moderation state reads as `unusable`, the same as a flag, so
 * the owner cannot tell waiting on a moderator from being flagged. `scanning` is only the scanner
 * not having finished.
 */
export function comCoverState(
  image: {
    nsfwLevel: number;
    needsReview: string | null;
    tosViolation: boolean;
    acceptableMinor: boolean;
    blockedFor: string | null;
    ingestion: string;
    ownPost: boolean;
    postPublished: boolean;
    sameModel: boolean;
    versionPublished: boolean;
  } | null
): ComCoverState | null {
  if (!image) return 'unusable';
  const pending = image.ingestion === 'Pending';
  if (
    image.needsReview != null ||
    image.tosViolation ||
    image.acceptableMinor ||
    image.blockedFor != null ||
    (!pending && image.ingestion !== 'Scanned') ||
    (!pending && !isComSafeLevel(image.nsfwLevel))
  )
    return 'unusable';
  if (!image.ownPost || !image.postPublished || !image.sameModel || !image.versionPublished)
    return 'version';
  return pending ? 'scanning' : null;
}

/**
 * A model's .com face: `Model.sfwName` / `sfwDescription`, shown in place of the name and
 * description to viewers who see no mature content. Not `sfwOnly`, which restricts what the
 * resource may generate.
 */
export type ModelSfwFaceSource = {
  name: string;
  description?: string | null;
  sfwName?: string | null;
  sfwDescription?: string | null;
};

/** A rating .com shows as is: rated, with only PG/PG-13 bits. What a .com cover must be. */
export function isComSafeLevel(nsfwLevel: number) {
  return nsfwLevel !== 0 && (nsfwLevel & sfwBrowsingLevelsFlag) === nsfwLevel;
}

/** An empty input or an empty RTE document is stored as NULL, never as a blank face. */
export function normalizeSfwFaceText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === '<p></p>') return null;
  return value ?? null;
}

/**
 * True when the viewer's browsing level holds no mature bits: everyone on .com, and anyone signed
 * out. An unknown level means a server-side caller with no viewer, which keeps the .red face.
 */
export function showsSfwFace(browsingLevel: number | null | undefined) {
  return !!browsingLevel && !Flags.intersects(browsingLevel, nsfwBrowsingLevelsFlag);
}

/**
 * The name and description this viewer should see, without the stored .com pair. A face is on
 * when `sfwName` is set; its description is not filled from the .red one when left blank.
 * Returns a new object, as callers pass rows from shared caches.
 */
export function resolveModelFace<T extends ModelSfwFaceSource>(
  model: T,
  showSfwFace: boolean
): Omit<T, 'sfwName' | 'sfwDescription'> {
  const { sfwName, sfwDescription, ...rest } = model;
  if (!showSfwFace || sfwName == null) return rest;
  return {
    ...rest,
    name: sfwName,
    ...('description' in model ? { description: sfwDescription ?? null } : {}),
  };
}

/**
 * What `servedModelFace` names models and versions for one viewer, where that differs from the
 * stored names: `models` by model id, `versions` (the listed versions of a `neutral` model) by
 * version id.
 */
export type ServedModelNames = {
  models: ReadonlyMap<number, string>;
  versions: ReadonlyMap<number, string>;
  /** Models served without their body (`neutral` and `title`). */
  neutral: ReadonlySet<number>;
  /** The models in `neutral` whose stored title is shown (`title`). */
  titleShown?: ReadonlySet<number>;
  /** The display type of each model in `neutral`, where the reader supplied it. */
  neutralTypes?: ReadonlyMap<number, string>;
};

/** The face `served` names this model by. */
export function servedFaceOf(served: ServedModelNames, modelId: number): ServedModelFace {
  if (served.neutral.has(modelId)) return served.titleShown?.has(modelId) ? 'title' : 'neutral';
  return served.models.has(modelId) ? 'face' : 'own';
}

/** The name a row that names a version by id serves it with. */
export function servedVersionName(
  served: ServedModelNames,
  modelId: number,
  versionId: number | null | undefined,
  storedName: string
) {
  if (!served.neutral.has(modelId)) return storedName;
  return (versionId != null && served.versions.get(versionId)) || neutralVersionName([], 0);
}

/**
 * Swaps the model name on rows that name a model by id (image resources, version lists,
 * notification details) for the served one, and the version name too when the row names it.
 */
export function withServedModelNames<T extends { modelId: number; modelName: string }>(
  rows: T[],
  served: ServedModelNames,
  version?: { id: keyof T; name: keyof T }
): T[] {
  if (!served.models.size) return rows;
  return rows.map((row) => {
    const name = served.models.get(row.modelId);
    if (!name) return row;
    const renamed: T = { ...row, modelName: name };
    const storedVersionName = version && row[version.name];
    if (version && typeof storedVersionName === 'string')
      Object.assign(renamed, {
        [version.name]: servedVersionName(
          served,
          row.modelId,
          row[version.id] as number | null | undefined,
          storedVersionName
        ),
      });
    return renamed;
  });
}

/**
 * Image and post resource rows, which also carry the stored `Model - Version` string in `name`:
 * a renamed model gets it rebuilt from the served pair. Rows with no model pass through.
 */
export function withServedResourceNames<
  T extends {
    modelId: number | null;
    modelName: string | null;
    modelVersionId: number;
    modelVersionName: string | null;
    name?: string | null;
  }
>(rows: T[], served: ServedModelNames): T[] {
  if (!served.models.size) return rows;
  return rows.map((row) => {
    if (row.modelId == null || !served.models.has(row.modelId)) return row;
    const [renamed] = withServedModelNames(
      [{ ...row, modelId: row.modelId, modelName: row.modelName ?? '' }],
      served,
      { id: 'modelVersionId', name: 'modelVersionName' }
    );
    const name = [renamed.modelName, renamed.modelVersionName].filter(Boolean).join(' - ');
    return { ...renamed, ...('name' in row ? { name } : {}) } as T;
  });
}

/**
 * Linked components keep the other model's names as they were when linked; serve them as that
 * model is served now.
 */
export function withServedLinkedComponentNames<
  T extends {
    modelId: number;
    modelName: string;
    versionId: number;
    versionName: string;
    fileName?: string | null;
    componentType?: string | null;
  }
>(components: T[], served: ServedModelNames): T[] {
  return withServedModelNames(components, served, { id: 'versionId', name: 'versionName' }).map(
    (component) =>
      served.neutral.has(component.modelId) && component.fileName
        ? {
            ...component,
            fileName: neutralFileName(
              component.fileName,
              null,
              component.componentType ?? 'Component'
            ),
          }
        : component
  );
}

/** Normalises a write that carries the face. Clearing the title turns the face off, description included. */
export function normalizeSfwFaceInput(data: {
  sfwName?: string | null;
  sfwDescription?: string | null;
}) {
  if (data.sfwName !== undefined) data.sfwName = normalizeSfwFaceText(data.sfwName);
  if (data.sfwDescription !== undefined)
    data.sfwDescription = normalizeSfwFaceText(data.sfwDescription);
  if (data.sfwName === null) data.sfwDescription = null;
}

/** The name a search hit renders with; only model hits carry a face. */
export function searchHitName(
  hit: { name: string; sfwName?: string | null },
  showSfwFace: boolean
) {
  return (showSfwFace && hit.sfwName) || hit.name;
}

/**
 * Whether a model's .com face is complete: a .com title and a .com cover the level computation
 * accepted, which is what puts safe bits in a mature model's `nsfwLevel`.
 */
export function hasCompleteSfwFace(model: {
  sfwName?: string | null;
  sfwCoverImageId?: number | null;
  nsfwLevel: number;
}) {
  return (
    model.sfwName != null &&
    model.sfwCoverImageId != null &&
    Flags.intersects(model.nsfwLevel, sfwBrowsingLevelsFlag)
  );
}

export type ModelFaceSite = 'com' | 'red';
/**
 * `face`: the .com pair. `own`: the stored .red pair. `neutral`: neither (`NEUTRAL_MODEL_NAME`).
 * `title`: the stored title alone, which a mature model gets on .com when nothing holds it back;
 * everything else (description, files, trigger words, version names) is served as for `neutral`.
 */
export type ServedModelFace = 'face' | 'own' | 'neutral' | 'title';

/** True for a face that serves neither pair: the body of the model is withheld. */
export const isBodyHiddenFace = (face: ServedModelFace) => face === 'neutral' || face === 'title';

/** `meta.systemNsfwLock.source` on a lock the listing intent check added at .com-face time. */
export const COM_FACE_INTENT_LOCK_SOURCE = 'com-face-intent';

/**
 * Whether a mature model's stored title is held back on .com. It is shown only on a positive
 * record: `meta.comTitleChecked.name` equals the title served and `.list` equals `listVersion`, the
 * version of the managed profanity list in force now (null when none is: nothing is clean then). A
 * model never checked, retitled since, or checked against another list version stays neutral. On top of that record, each read fails closed:
 * - the listing intent check's lock marker, even if a moderator has since lifted the lock, or its
 *   stored detection while nobody has overturned it, lock applied or not;
 * - the save-time profanity filter's marker for the title, or any recorded `profanityMatches`.
 *   That is a conservative read of legacy rows, which have no per-field marker, and of matches
 *   recorded over title and description together;
 * - a .com face the re-check removed.
 */
export function isComTitleHeld(
  meta: unknown,
  name: string | null | undefined,
  listVersion: string | null
): boolean {
  const m = meta as {
    comTitleChecked?: { name?: unknown; list?: unknown } | null;
    comFaceIntent?: { detected?: unknown; overturnedAt?: unknown } | null;
    systemNsfwLock?: { source?: unknown; fields?: unknown } | null;
    profanityMatches?: unknown;
    comFaceRemoved?: unknown;
  } | null;
  if (!m || typeof m !== 'object') return true;
  if (name == null || m.comTitleChecked?.name !== name) return true;
  if (listVersion == null || m.comTitleChecked.list !== listVersion) return true;
  const marker = m.systemNsfwLock;
  if (marker && typeof marker === 'object') {
    if (marker.source === COM_FACE_INTENT_LOCK_SOURCE) return true;
    if (Array.isArray(marker.fields) && marker.fields.includes('name')) return true;
  }
  // A detection nobody overturned holds the title whether or not the lock was ever applied.
  if (m.comFaceIntent?.detected === true && !m.comFaceIntent.overturnedAt) return true;
  if (Array.isArray(m.profanityMatches) ? m.profanityMatches.length > 0 : !!m.profanityMatches)
    return true;
  return !!m.comFaceRemoved;
}

/**
 * The public API serves by its caller's levels, not by host: .com's rules for a caller held to
 * safe levels, the stored names otherwise.
 */
export function apiModelFaceSite(showSfwFace: boolean): ModelFaceSite {
  return showSfwFace ? 'com' : 'red';
}

/** Only a host resolved as red-capable is .red; an unknown host gets .com's answer. */
export function modelFaceSite(color: string | undefined): ModelFaceSite {
  return color === 'red' ? 'red' : 'com';
}

/**
 * Who a model's text is for: a person (by their browsing level; `editorRead` is the owner's or a
 * moderator's editor read, which keeps the stored .red pair), or a link preview, which has no viewer.
 */
export type ModelFaceAudience =
  | { kind: 'viewer'; showSfwFace: boolean; editorRead?: boolean }
  | { kind: 'linkPreview' };

/**
 * Which title and description a host serves a model with. On .com a mature model never shows its
 * .red description: it shows its .com pair only while that pair lists it there, else its stored
 * title alone when `isComTitleHeld` reads no hold, else a neutral name. On
 * .red a viewer with no mature levels (anyone signed out included) gets a mature model's .com pair,
 * or the neutral name when it has none or the re-check took it off .com. A link preview of a
 * mature model shows its .red pair; otherwise a link preview is drawn as for a signed-out viewer.
 * The owner's or a moderator's editor read keeps the stored .red pair on either host.
 * `titleListVersion` is `readTitleListVersion()`: the managed list version a .com title must have
 * been checked against.
 */
export function servedModelFace(
  model: {
    nsfw: boolean;
    nsfwLevel: number;
    sfwName?: string | null;
    sfwCoverImageId?: number | null;
    meta?: unknown;
    name?: string;
  },
  site: ModelFaceSite,
  audience: ModelFaceAudience,
  titleListVersion: string | null
): ServedModelFace {
  if (audience.kind === 'viewer' && audience.editorRead) return 'own';
  const showSfwFace = audience.kind === 'linkPreview' || audience.showSfwFace;
  const viewer = audience.kind === 'viewer';
  if (!model.nsfw) return showSfwFace && model.sfwName != null ? 'face' : 'own';
  const removed = !!(model.meta as { comFaceRemoved?: unknown } | null)?.comFaceRemoved;
  if (site === 'red') {
    if (!viewer || !showSfwFace) return 'own';
    return model.sfwName != null && !removed ? 'face' : 'neutral';
  }
  if (showSfwFace && !removed && hasCompleteSfwFace(model)) return 'face';
  return isComTitleHeld(model.meta, model.name, titleListVersion) ? 'neutral' : 'title';
}

/** The title and description a served face shows, for a model read with its stored pairs. */
export function servedModelText(
  model: {
    name: string;
    description?: string | null;
    sfwName?: string | null;
    sfwDescription?: string | null;
  },
  face: ServedModelFace
) {
  if (face === 'neutral') return { name: NEUTRAL_MODEL_NAME, description: null };
  if (face === 'title') return { name: model.name, description: null };
  if (face === 'face' && model.sfwName != null)
    return { name: model.sfwName, description: model.sfwDescription ?? null };
  return { name: model.name, description: model.description ?? null };
}

/** e.g. `LoRA.safetensors`, or `LoRA VAE.safetensors` for a non-Model file type. */
export function neutralFileName(
  fileName: string,
  fileType: string | null | undefined,
  typeName: string
) {
  const name = !fileType || fileType === 'Model' ? typeName : `${typeName} ${fileType}`;
  return `${name}${plainFileExtension(fileName)}`;
}

/** The stored name comes from a client too, so an extension that is not plain is not kept. */
export function plainFileExtension(fileName: string) {
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot) : '';
  return /^\.[A-Za-z0-9]{1,16}$/.test(ext) ? ext : '';
}

const numberedVersionName = (at: number, count: number) => `V${count - at}`;

/**
 * A version's neutral name, by its place among the versions the model page lists (display order,
 * the last shown is `V1`). A version the page does not list is named as if it were the only one.
 */
export function neutralVersionName(listedVersionIds: readonly number[], versionId: number) {
  const at = listedVersionIds.indexOf(versionId);
  return at === -1 ? numberedVersionName(0, 1) : numberedVersionName(at, listedVersionIds.length);
}

/**
 * Numbers versions in display order (the last shown is `V1`), drops trigger words and training
 * prompt text, and names files and linked components by type. The version description is
 * cleared by the caller. Linked components point at other models whose face is unknown here, so
 * every one is renamed.
 */
export function neutralVersionText<
  V extends {
    name: string;
    trainedWords?: string[] | null;
    trainingDetails?: {
      samplePrompts?: string[];
      samplesOverrides?: unknown[];
      negativePrompt?: string;
      continueFromEpoch?: { sourceVersionName?: string };
    } | null;
    files: { name: string; type?: string | null; overrideName?: string | null }[];
    linkedComponents?: {
      modelName?: string | null;
      versionName?: string | null;
      fileName?: string | null;
      componentType?: string | null;
    }[];
  }
>(versions: V[], typeName: string): V[] {
  return versions.map(
    (version, i): V => ({
      ...version,
      name: numberedVersionName(i, versions.length),
      trainedWords: [],
      trainingDetails: version.trainingDetails
        ? {
            ...version.trainingDetails,
            samplePrompts: [],
            samplesOverrides: [],
            negativePrompt: undefined,
            continueFromEpoch: version.trainingDetails.continueFromEpoch && {
              ...version.trainingDetails.continueFromEpoch,
              sourceVersionName: undefined,
            },
          }
        : version.trainingDetails,
      files: version.files.map((file) => ({
        ...file,
        name: neutralFileName(file.name, file.type, typeName),
        overrideName: null,
      })),
      linkedComponents: version.linkedComponents?.map((component) => ({
        ...component,
        modelName: component.componentType ?? 'Component',
        versionName: component.componentType ?? 'Component',
        fileName: component.fileName
          ? neutralFileName(component.fileName, null, component.componentType ?? 'Component')
          : component.fileName,
      })),
    })
  );
}

/**
 * The title a mature model gets where it has no face to show. feed-go reads it from
 * `modelface.json`: after an edit, run `pnpm exec tsx scripts/feed-go-modelface.ts` and regenerate
 * the golden fixtures.
 */
export const NEUTRAL_MODEL_NAME = 'Mature model (hidden by your browsing settings)';

/**
 * The cover a viewer gets: the .com one for a .com viewer when the model has a complete face, or
 * when the model isn't mature (its .com showcase sets that cover, with no face needed), otherwise
 * the creator's .red pick.
 */
export function pickCoverImageId(
  model: {
    hasSfwFace?: boolean;
    nsfw?: boolean;
    coverImageId?: number | null;
    sfwCoverImageId?: number | null;
  },
  showSfwFace: boolean
) {
  const comCover =
    showSfwFace && (model.hasSfwFace || model.nsfw === false) ? model.sfwCoverImageId : null;
  return comCover ?? model.coverImageId ?? null;
}

/** Puts the chosen cover first. Returns the list unchanged when there is no cover. */
export function hoistCoverImage<T extends { id: number }>(images: T[], cover: T | undefined): T[] {
  if (!cover) return images;
  return [cover, ...images.filter((image) => image.id !== cover.id)];
}

/** A mature model listed on .com through its face sends that viewer only its PG/PG-13 images. */
export function imagesForFace<T extends { nsfwLevel: number }>(
  images: T[],
  model: { nsfw?: boolean; hasSfwFace?: boolean },
  showSfwFace: boolean
) {
  if (!showSfwFace || !model.nsfw || !model.hasSfwFace) return images;
  return images.filter((image) => isComSafeLevel(image.nsfwLevel));
}

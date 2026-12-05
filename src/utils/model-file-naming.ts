import { constants } from '~/server/common/constants';
import type { ModelFileType } from '~/server/common/constants';
import { ModelType } from '~/shared/utils/prisma/enums';
import { filenamize, getDisplayName, replaceInsensitive } from '~/utils/string-helpers';
import {
  neutralFileName,
  plainFileExtension,
  type ServedModelNames,
} from '~/shared/utils/model-sfw-face';

export type NameableModel = { name: string; type: ModelType };
export type NameableVersion = { name: string; trainedWords?: string[] };
export type NameableFile = {
  id?: number;
  name: string;
  overrideName?: string | null;
  type: ModelFileType | string;
  /** Prisma hands this back as JsonValue; `variantSuffix` narrows it rather than trusting a cast. */
  metadata?: unknown;
};

/** A version name that only repeated the model name leaves nothing behind, and an empty segment
 * would otherwise show up as a trailing or doubled underscore. */
function joinNameParts(...parts: string[]) {
  return parts.filter(Boolean).join('_');
}

function computeFileName({
  model,
  modelVersion,
  file,
}: {
  model: NameableModel;
  modelVersion: NameableVersion;
  file: NameableFile;
}) {
  let fileName = file.name;
  const modelName = filenamize(model.name);
  // Strip the model name in both spellings: a version called "BB Bunny v2" repeats it raw, one
  // called "bbBunnyV2" repeats it filenamized, and either way the segment would be doubled.
  // Trimmed because the strip leaves the separator behind, and a leading empty segment is what
  // `camelCase` capitalises — "BB Bunny v2" would come out as `V2` rather than `v2`.
  let versionName = filenamize(
    replaceInsensitive(replaceInsensitive(modelVersion.name, model.name, ''), modelName, '').trim()
  );
  if (versionName === modelName) versionName = '';

  // A LoRA keeps the name its creator uploaded — creators encode the base model, the variant or the
  // character there, and `<model>_<version>` cannot carry any of it.
  const keepsUploadedName =
    ((model.type === ModelType.LORA || model.type === ModelType.LoCon) &&
      !isTrainerBlobFileName(file.name)) ||
    modelName.length === 0;
  if (keepsUploadedName) return fileName;

  const ext = file.name.split('.').pop();
  if (!constants.modelFileTypes.includes(file.type as ModelFileType)) return file.name;
  const fileType = file.type as ModelFileType;

  if (fileType === 'Training Data') {
    fileName = `${joinNameParts(modelName, versionName, 'trainingData')}.zip`;
  } else if (model.type === ModelType.TextualInversion) {
    const trainedWord = modelVersion.trainedWords?.[0];
    let fileSuffix = '';
    if (fileType === 'Negative') fileSuffix = '-neg';

    if (trainedWord) fileName = `${trainedWord}${fileSuffix}.${ext}`;
  } else if (fileType !== 'VAE') {
    let fileSuffix = '';
    if (fileName.toLowerCase().includes('-inpainting')) {
      versionName = versionName.replace(/_?inpainting/i, '');
      fileSuffix = '-inpainting';
    } else if (fileName.toLowerCase().includes('.instruct-pix2pix')) {
      versionName = versionName.replace(/_?instruct|-?pix2pix/gi, '');
      fileSuffix = '.instruct-pix2pix';
    } else if (fileType === 'Text Encoder') fileSuffix = '_txt';

    fileName = `${joinNameParts(modelName, versionName)}${fileSuffix}.${ext}`;
  }
  return fileName;
}

/** Basenames that say nothing about the model they belong to: framework and trainer defaults. */
export const GENERIC_FILE_BASENAMES = [
  'model',
  'diffusion_pytorch_model',
  'pytorch_model',
  'pytorch_lora_weights',
  'adapter_model',
  'text_encoder',
  'text_encoder_2',
  'unet',
  'transformer',
  'vae',
  'ae',
  'clip',
  'checkpoint',
  'weights',
  'output',
  'final',
  'last',
  'untitled',
  'file',
  'download',
] as const;

const genericBasenames = new Set<string>(GENERIC_FILE_BASENAMES);
const genericNamePatterns = [
  /-\d+-of-\d+$/, // shard: model-00001-of-00003
  /^[0-9a-hjkmnp-tv-z]{26}$/, // ULID: a training job id
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, // UUID
  /^[0-9a-f]{16,}$/, // hash
  /^\d+$/,
];

/**
 * The name a trainer publish stores: the orchestrator blob id (a 26-character ULID, Crockford
 * alphabet, so no I, L, O or U), optionally followed by the 8-character token `uniqueAssetKey` adds.
 * Keep it exact: a looser match would replace names creators typed.
 */
const trainerBlobFileName = /^[0-9A-HJKMNP-TV-Z]{26}(\.[A-Za-z0-9]{8})?\.safetensors$/;
export function isTrainerBlobFileName(fileName: string) {
  return trainerBlobFileName.test(fileName);
}

/** What the file editor shows: the rename, else the download name in place of a trainer blob id. */
export function editorFileName(file: {
  name: string;
  overrideName?: string | null;
  downloadName?: string | null;
}) {
  if (file.overrideName) return file.overrideName;
  if (file.downloadName && isTrainerBlobFileName(file.name)) return file.downloadName;
  return file.name;
}

export function isGenericFileName(fileName: string) {
  const dot = fileName.lastIndexOf('.');
  const basename = (dot > 0 ? fileName.slice(0, dot) : fileName)
    .toLowerCase()
    .replace(/\.(fp16|fp32|bf16|fp8)$/, '');
  if (!basename || genericBasenames.has(basename)) return true;
  return genericNamePatterns.some((pattern) => pattern.test(basename));
}

/**
 * The name before siblings are considered: the uploaded name, which is what the model page lists
 * and what workflows look files up by, unless it is generic.
 */
function preferredFileName(args: Parameters<typeof computeFileName>[0]) {
  const { model, file } = args;
  // A Textual Inversion's filename is its prompt token in A1111, and training data is loaded by no
  // workflow tool, so both keep the scheme.
  if (model.type === ModelType.TextualInversion || file.type === 'Training Data')
    return computeFileName(args);
  return isGenericFileName(file.name) || isTrainerBlobFileName(file.name)
    ? computeFileName(args)
    : file.name;
}

/** Windows and macOS file systems ignore case, so names equal in any case overwrite each other. */
function fileNameKey(fileName: string) {
  return fileName.toLowerCase();
}

function insertBeforeExtension(fileName: string, suffix: string) {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return `${fileName}_${suffix}`;
  return `${fileName.slice(0, dot)}_${suffix}${fileName.slice(dot)}`;
}

function variantSuffix(file: NameableFile) {
  const metadata = (file.metadata ?? {}) as Record<string, unknown>;
  return [metadata.size, metadata.fp, metadata.quantType]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .map((part) => filenamize(part))
    .join('_');
}

/**
 * Names every file on a version at once, so no two share a name. A file keeps its preferred name
 * unless another file's preferred name equals it; the colliding files then try the scheme name,
 * then the scheme with the variant suffix, then with the file id, each accepted only if no other
 * file holds or is trying the same name.
 */
function nameVersionFiles(
  model: NameableModel,
  modelVersion: NameableVersion,
  files: NameableFile[]
): string[] {
  const names = files.map(
    (file) => file.overrideName || preferredFileName({ model, modelVersion, file })
  );
  const counts = new Map<string, number>();
  for (const name of names) counts.set(fileNameKey(name), (counts.get(fileNameKey(name)) ?? 0) + 1);

  const taken = new Set<string>();
  let moving: number[] = [];
  files.forEach((file, i) => {
    if (file.overrideName || counts.get(fileNameKey(names[i])) === 1)
      taken.add(fileNameKey(names[i]));
    else moving.push(i);
  });

  const schemeOf = (file: NameableFile) => computeFileName({ model, modelVersion, file });
  const stages: Array<(file: NameableFile) => string | undefined> = [
    schemeOf,
    (file) => {
      const suffix = variantSuffix(file);
      return suffix ? insertBeforeExtension(schemeOf(file), suffix) : undefined;
    },
    (file) =>
      file.id != null ? insertBeforeExtension(schemeOf(file), String(file.id)) : undefined,
  ];
  for (const stage of stages) {
    const candidates = moving.map((i) => stage(files[i]));
    const tried = new Map<string, number>();
    for (const candidate of candidates) {
      if (candidate)
        tried.set(fileNameKey(candidate), (tried.get(fileNameKey(candidate)) ?? 0) + 1);
    }
    moving = moving.filter((i, j) => {
      const candidate = candidates[j];
      if (!candidate) return true;
      const key = fileNameKey(candidate);
      if (taken.has(key) || tried.get(key) !== 1) return true;
      names[i] = candidate;
      taken.add(key);
      return false;
    });
  }

  // Nothing above told these apart: no id, or `<scheme>_<id>` is another file's uploaded name.
  for (const i of moving) {
    const base = files[i].id != null ? `${files[i].id}_` : '';
    let attempt = 1;
    let candidate: string;
    do {
      candidate = insertBeforeExtension(schemeOf(files[i]), `${base}${attempt++}`);
    } while (taken.has(fileNameKey(candidate)));
    names[i] = candidate;
    taken.add(fileNameKey(candidate));
  }
  return names;
}

/**
 * The download filename for one file, unique among the files it sits beside. Without `versionFiles`
 * every file on a version resolves to the same name, which is how a version offering full and
 * pruned downloads served both under one name and the second overwrote the first.
 */
export function resolveModelFileName({
  model,
  modelVersion,
  file,
  versionFiles,
}: {
  model: NameableModel;
  modelVersion: NameableVersion;
  file: NameableFile;
  versionFiles?: NameableFile[];
}): string {
  if (file.overrideName) return headerSafeName(file.overrideName);
  if (!versionFiles?.length)
    return headerSafeName(preferredFileName({ model, modelVersion, file }));

  // API callers pass a destructured copy of the file, so find it by id, or by content without one.
  let index = versionFiles.indexOf(file);
  if (index < 0 && file.id != null) index = versionFiles.findIndex((c) => c.id === file.id);
  if (index < 0 && file.id == null) {
    index = versionFiles.findIndex(
      (c) =>
        c.id == null &&
        c.name === file.name &&
        (c.overrideName ?? null) === (file.overrideName ?? null) &&
        c.type === file.type &&
        JSON.stringify(c.metadata) === JSON.stringify(file.metadata)
    );
  }
  const files = index < 0 ? [file, ...versionFiles] : versionFiles;
  return headerSafeName(nameVersionFiles(model, modelVersion, files)[index < 0 ? 0 : index]);
}

/** Read-time header safety for every returned name; stored and uploaded names were never cleaned. */
function headerSafeName(fileName: string) {
  return fileName
    .replace(unsafeNameChars, '')
    .replace(/["\\]/g, '_')
    .replace(/%(?=[0-9a-f]{2})/gi, '_');
}

/** UTF-8 bytes, under the 255 most file systems allow, with room for a browser's ` (1)`. */
export const MAX_OVERRIDE_NAME_BYTES = 200;

// Bidi overrides and zero-width characters spoof a displayed name.
const unsafeNameChars = /[\p{Cc}\p{Cf}]/gu;

/**
 * The server's copy of a creator's download name, ending in the stored file's extension when that
 * extension is plain. Null when nothing is left, which clears the override.
 */
export function sanitizeOverrideName(value: string | null | undefined, storedName: string) {
  if (value == null) return null;
  const ext = plainFileExtension(storedName);
  let base = value
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .replace(unsafeNameChars, '')
    .replace(/["\\/:*?<>|]/g, '_')
    .replace(/%(?=[0-9a-f]{2})/gi, '_')
    .trim();
  if (ext && base.toLowerCase().endsWith(ext.toLowerCase())) base = base.slice(0, -ext.length);
  // Leading dots hide a file or climb a directory; trailing ones Windows drops.
  base = base.replace(/^[\s.]+|[\s.]+$/g, '');

  const encoder = new TextEncoder();
  const budget = MAX_OVERRIDE_NAME_BYTES - encoder.encode(ext).length;
  let bytes = 0;
  let kept = '';
  for (const char of base) {
    bytes += encoder.encode(char).length;
    if (bytes > budget) break;
    kept += char;
  }
  base = kept.replace(/[\s.]+$/, '');

  return base ? `${base}${ext}` : null;
}

/** The variant suffix built only from known values: fp and quantType are otherwise free text. */
function knownVariantSuffix(file: NameableFile) {
  const metadata = (file.metadata ?? {}) as Record<string, unknown>;
  const known = (value: unknown, set: readonly string[]) =>
    typeof value === 'string' && set.includes(value) ? value : undefined;
  return [
    known(metadata.size, constants.modelFileSizes),
    known(metadata.fp, constants.modelFileFp),
    known(metadata.quantType, constants.modelFileQuantTypes),
  ]
    .filter((part): part is string => !!part && part !== 'None')
    .map((part) => filenamize(part))
    .join('_');
}

/**
 * A neutral model's file named by its type alone, unique among the files it sits beside: a name
 * another file on the version shares takes the file's known variant suffix, or else its id.
 */
function neutralVersionFileName({
  model,
  file,
  versionFiles,
}: Parameters<typeof resolveModelFileName>[0]) {
  const typeName = getDisplayName(model.type);
  const named = (f: NameableFile) => neutralFileName(f.name, f.type, typeName);
  const name = named(file);
  const isFile = (f: NameableFile) => f === file || (file.id != null && f.id === file.id);
  const clashing = (versionFiles ?? []).filter(
    (f) => !isFile(f) && fileNameKey(named(f)) === fileNameKey(name)
  );
  if (!clashing.length) return name;

  const suffixed = (f: NameableFile) => {
    const suffix = knownVariantSuffix(f);
    return suffix ? insertBeforeExtension(named(f), suffix) : named(f);
  };
  const own = suffixed(file);
  if (own !== name && !clashing.some((f) => fileNameKey(suffixed(f)) === fileNameKey(own)))
    return own;
  return file.id != null ? insertBeforeExtension(name, String(file.id)) : name;
}

/**
 * `resolveModelFileName` for a reader `served` names models for: a neutral model's file is named
 * by its type alone, as `neutralVersionText` names it. A model served under its .com face drops the
 * override: the file keeps its uploaded name, and a generic or trainer-blob name is built against
 * the face title.
 */
export function servedModelFileName(
  { modelId, ...naming }: Parameters<typeof resolveModelFileName>[0] & { modelId: number },
  served: ServedModelNames
) {
  if (served.neutral.has(modelId)) return headerSafeName(neutralVersionFileName(naming));
  const name = served.models.get(modelId);
  if (!name) return resolveModelFileName(naming);
  const unOverridden = <F extends NameableFile>(f: F): F => ({ ...f, overrideName: null });
  return resolveModelFileName({
    ...naming,
    model: { ...naming.model, name },
    file: unOverridden(naming.file),
    versionFiles: naming.versionFiles?.map(unOverridden),
  });
}

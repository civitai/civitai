import type { Generator } from '@civitai/generation-metadata';
/* eslint-disable no-restricted-imports -- this adapter IS the sanctioned wrapper */
import {
  applyPlugins,
  comfyUiParser,
  createParserContext,
  defaultParsers,
  encodeMetadata as encodePackageMetadata,
  generationMetadataSchema,
  parseGenerationText,
} from '@civitai/generation-metadata';
/* eslint-enable no-restricted-imports */
import { civitai, readCivitaiMetadata } from '@civitai/generation-metadata/civitai';
import { escapeHtml } from '@civitai/shared/html-escape';
import type { ImageMetaProps } from '~/server/schema/image.schema';
import { imageMetaSchema } from '~/server/schema/image.schema';
import { calculateSizeInMegabytes } from '~/utils/json-helpers';
import { readVideoMetadata } from '~/utils/metadata/video-metadata';

/**
 * Thin adapter over @civitai/generation-metadata, keeping this module's historical
 * surface so call sites don't all change at once. Parsing/encoding live in the
 * package (with the civitai plugin baked in); this file owns the app-only
 * pieces: imageMetaSchema re-validation (which also strips `extra` to the
 * app's shape) and the clipboard helpers.
 *
 * The `extra` stripping has a cost: the package's normalizeCivitaiGeneration
 * recovers on-site width/height from `raw.extra`, so rows stored through
 * getMetadata() can't use that recovery — take dimensions from the Image row,
 * which stores them anyway.
 */

const PLUGINS = [civitai()];

const LORA_TYPES = new Set(['lora', 'lycoris', 'locon', 'dora']);
const loraKey = (name: string) =>
  name
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(safetensors|ckpt|pt|bin)$/i, '')
    .toLowerCase();

/**
 * An image-saver PNG carries A1111 `parameters` beside its ComfyUI graph, and the A1111 parser
 * wins: it builds LoRA resources from `Lora hashes`, which hold no weight, and keeps the graph only
 * as the `comfy` blob. The strengths are on the graph's loader nodes, so a LoRA the text left
 * unweighted takes its weight from the graph LoRA with the same file name. Without it,
 * get_image_resources stores every such LoRA at strength 100.
 */
function withComfyLoraWeights<T extends { resources?: unknown; comfy?: unknown }>(
  raw: T,
  tags: Record<string, unknown>
): T {
  const resources = raw.resources as
    | { type?: string; name?: string; weight?: number }[]
    | undefined;
  if (!raw.comfy || !Array.isArray(resources)) return raw;
  if (!resources.some((r) => r.weight == null && r.name && LORA_TYPES.has(r.type ?? '')))
    return raw;

  let graphLoras: { name: string; strength?: number }[];
  try {
    const ctx = createParserContext(applyPlugins(PLUGINS, defaultParsers).context);
    const state = comfyUiParser.detect(tags, ctx);
    if (!state) return raw;
    graphLoras = (comfyUiParser.parse(state, ctx).additionalResources ?? []) as typeof graphLoras;
  } catch {
    return raw;
  }
  const strengths = new Map<string, number>();
  for (const lora of graphLoras)
    if (lora.strength != null) strengths.set(loraKey(lora.name), lora.strength);
  if (!strengths.size) return raw;

  return {
    ...raw,
    resources: resources.map((r) => {
      if (r.weight != null || !r.name || !LORA_TYPES.has(r.type ?? '')) return r;
      const weight = strengths.get(loraKey(r.name));
      return weight == null ? r : { ...r, weight };
    }),
  };
}

export const legacyTypeToGenerator = {
  automatic: 'automatic1111',
  swarmui: 'swarmui',
  rfooocus: 'ruinedfooocus',
  comfy: 'comfyui',
} as const satisfies Record<string, Generator>;
type LegacyParserType = keyof typeof legacyTypeToGenerator;

/**
 * `file` is a File/Blob, raw image bytes (server callers holding a Buffer), or a URL
 * string (http/data/blob) — local filesystem paths were never part of this surface.
 *
 * `parse()` returns the raw bag unvalidated; `getMetadata()` re-validates via
 * imageMetaSchema, which also strips `extra` to the app's shape — call sites
 * that store meta depend on getMetadata's stripping, not parse's fidelity.
 */
export async function ExifParser(file: File | Blob | Uint8Array | string) {
  const read = await readCivitaiMetadata(file);
  const md = { ...read, raw: withComfyLoraWeights(read.raw, read.exif) };

  function parse() {
    return Object.keys(md.raw).length > 0 ? (md.raw as ImageMetaProps) : undefined;
  }

  function encode(meta: ImageMetaProps) {
    if (!md.generator) return '';
    return encodePackageMetadata(meta, md.generator, { plugins: PLUGINS });
  }

  function isMadeOnSite() {
    return md.civitai?.madeOnSite ?? false;
  }

  async function getMetadata() {
    const result = imageMetaSchema.safeParse(md.raw ?? {});
    return result.success ? result.data : {};
  }

  // `media` exposes the package's full envelope (incl. the plugin's normalized
  // view at `civitai.generation`) for call sites migrating past the legacy surface
  return { exif: md.exif, parse, encode, getMetadata, isMadeOnSite, media: md };
}

export async function getMetadata(file: File | Blob | Uint8Array | string) {
  const parser = await ExifParser(file);
  return parser.getMetadata();
}

/**
 * The package's `readMetadata` only accepts image bytes, so tags lifted out of another container
 * (video) go through its parser registry directly, with the same civitai plugin.
 */
function parseMetadataFromTags(tags: Record<string, unknown>) {
  try {
    const { parsers, context } = applyPlugins(PLUGINS, defaultParsers);
    const ctx = createParserContext(context);
    for (const parser of parsers) {
      let state: unknown;
      try {
        state = parser.detect(tags, ctx);
      } catch {
        continue;
      }
      if (!state) continue;
      const result = generationMetadataSchema.safeParse(parser.parse(state, ctx));
      return result.success ? withComfyLoraWeights(result.data, tags) : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function VideoMetadataParser(file: Blob) {
  const exif = await readVideoMetadata(file);
  const raw = parseMetadataFromTags(exif);
  return {
    exif,
    parse: () => raw,
    getMetadata: async () => {
      const result = imageMetaSchema.safeParse(raw ?? {});
      return result.success ? result.data : {};
    },
  };
}

const MAX_COMFY_MB = 1;

/**
 * An upload whose ComfyUI graph is over the size limit is not refused: it keeps its prompt,
 * settings and resources and loses only the `comfy` blob, which is not stored past the limit.
 */
export function dropOversizedComfy<T extends ImageMetaProps>(meta: T): T {
  if (meta.comfy && calculateSizeInMegabytes(meta.comfy) > MAX_COMFY_MB) {
    const { comfy: _, ...rest } = meta;
    return rest as T;
  }
  return meta;
}

export async function getVideoMetadata(file: Blob) {
  const parser = await VideoMetadataParser(file);
  if (!parser.parse()) return undefined;
  const result = imageMetaSchema.safeParse(parser.parse());
  if (!result.success) return undefined;
  return dropOversizedComfy(result.data);
}

export function encodeMetadata(meta: ImageMetaProps, type: LegacyParserType = 'automatic') {
  return encodePackageMetadata(meta, legacyTypeToGenerator[type], { plugins: PLUGINS });
}

export const parsePromptMetadata = (generationDetails: string) => {
  // note: the package validates on parse, so numeric fields come back as
  // numbers where the old in-app parser returned raw strings
  const raw = parseGenerationText(generationDetails, { plugins: PLUGINS }).raw;
  // same imageMetaSchema pass as getMetadata(), so a pasted-then-stored meta
  // goes through the identical extra-stripping as an uploaded file's
  const result = imageMetaSchema.safeParse(raw);
  return (result.success ? result.data : raw) as ImageMetaProps;
};

// #region [clipboard utilities]
const CIVITAI_META_ATTR = 'data-civitai-metadata';

/** Copies metadata to clipboard with both text/plain (A1111 format) and text/html (lossless JSON) */
export async function copyMetadataToClipboard(meta: ImageMetaProps): Promise<boolean> {
  const textPlain = encodeMetadata(meta);
  const jsonMeta = JSON.stringify(meta);
  const escapedText = escapeHtml(textPlain);
  const textHtml = `<div ${CIVITAI_META_ATTR}="${encodeURIComponent(
    jsonMeta
  )}">${escapedText}</div>`;

  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/plain': new Blob([textPlain], { type: 'text/plain' }),
        'text/html': new Blob([textHtml], { type: 'text/html' }),
      }),
    ]);
    return true;
  } catch {
    // Fallback to text-only for older browsers
    try {
      await navigator.clipboard.writeText(textPlain);
      return true;
    } catch {
      return false;
    }
  }
}

/** Extracts structured Civitai metadata from clipboard HTML content */
export function extractCivitaiMetadata(html: string): Record<string, unknown> | null {
  const match = html.match(new RegExp(`${CIVITAI_META_ATTR}="([^"]*)"`));
  if (!match?.[1]) return null;
  try {
    return JSON.parse(decodeURIComponent(match[1]));
  } catch {
    return null;
  }
}
// #endregion

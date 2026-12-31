import { Prisma } from '@prisma/client';

// Shared on-site predicate. An image/video is considered "made on Civitai" when
// it has `civitaiResources` in its meta, no `Version` key, and either no `Model`
// key or a `Model` value that is a Civitai AIR URN (urn:air:...).
// isImageMetaOnSite also accepts song and source-workflow outputs (below); imageOnSiteSql does not.
//
// `Version` and a non-AIR `Model` are markers left by external tooling
// (A1111, ComfyUI, etc.) — they override the civitaiResources signal because
// the metadata was post-processed off-site. An AIR-formatted `Model` is a
// Civitai-native identifier so it does NOT disqualify on-site.
//
// Video generations posted from the Queue/Feed carry `civitaiResources` too,
// so they're covered by the same predicate — no separate engine check needed.

// Songs record no civitaiResources, so txt2music plus an audio base model marks them: `baseModel`,
// or the ecosystem key older meta records. feed-go mirrors these and ON_SITE_SOURCE_WORKFLOWS
// (internal/generationdata onSite); change both.
export const ON_SITE_AUDIO_BASE_MODELS = new Set([
  'ACE Audio',
  'MiniMax Music 3',
  'YuE2',
  'Sonilo',
  'Seed Audio',
]);

export const ON_SITE_AUDIO_ECOSYSTEMS = new Set([
  'Ace',
  'MiniMaxMusic3',
  'YuE2',
  'Sonilo',
  'SeedAudio',
]);

// These workflows record no civitaiResources when their source had none to carry (an uploaded
// source, or one whose generation data was lost), so the workflow alone marks them.
export const ON_SITE_SOURCE_WORKFLOWS = new Set([
  'vid2vid:upscale',
  'vid2vid:interpolate',
  'vid2vid:preprocess',
  'img2img:preprocess',
  'img2img:remove-background',
]);

function isOnSiteSongMeta(m: Record<string, unknown>) {
  if (m.workflow !== 'txt2music') return false;
  return (
    (typeof m.baseModel === 'string' && ON_SITE_AUDIO_BASE_MODELS.has(m.baseModel)) ||
    (typeof m.ecosystem === 'string' && ON_SITE_AUDIO_ECOSYSTEMS.has(m.ecosystem))
  );
}

function isOnSiteSourceWorkflowMeta(m: Record<string, unknown>) {
  return typeof m.workflow === 'string' && ON_SITE_SOURCE_WORKFLOWS.has(m.workflow);
}

export function isImageMetaOnSite(meta: unknown): boolean {
  if (!meta || typeof meta !== 'object') return false;
  const m = meta as Record<string, unknown>;

  if (!('civitaiResources' in m) && !isOnSiteSongMeta(m) && !isOnSiteSourceWorkflowMeta(m)) {
    return false;
  }
  if ('Version' in m) return false;
  if ('Model' in m && !(typeof m.Model === 'string' && m.Model.startsWith('urn:air:'))) {
    return false;
  }
  return true;
}

// SQL fragment producing the same boolean. `metaColumn` is the qualified column
// reference (e.g. `i.meta`). Defaults to `i.meta` which matches the convention
// in every current callsite.
export function imageOnSiteSql(metaColumn = 'i.meta'): Prisma.Sql {
  const col = Prisma.raw(metaColumn);
  return Prisma.sql`(
    ${col}->>'civitaiResources' IS NOT NULL
    AND NOT (${col} ? 'Version')
    AND (NOT (${col} ? 'Model') OR (${col}->>'Model') LIKE 'urn:air:%')
  )`;
}

import { throwAuthorizationError } from '~/server/utils/errorHandling';
import { generationDataSignInRequired } from '~/shared/utils/generation-data-access';

export const GENERATION_DATA_SIGN_IN_MESSAGE = 'Sign in to see generation data';

/**
 * Refuses a signed-out viewer with UNAUTHORIZED (401 on REST) while `generationDataRequiresLogin`
 * is on. Call it before any read: nothing is looked up for a refused viewer.
 */
export function assertGenerationDataAccess({
  user,
  features,
}: {
  user?: unknown;
  features: { generationDataRequiresLogin?: boolean } | null | undefined;
}) {
  if (generationDataSignInRequired({ signedIn: !!user, features }))
    throwAuthorizationError(GENERATION_DATA_SIGN_IN_MESSAGE);
}

/**
 * An image row without its `meta` (prompt, settings) when `withheld`. `meta` reads `null`, which
 * every reader already handles for an image with no metadata or with `hideMeta`.
 */
export function withoutImageMetaIf<T extends { meta?: unknown }>(withheld: boolean, image: T): T {
  return withheld ? ({ ...image, meta: null } as T) : image;
}

/**
 * The image feed input to read for this viewer: while `generationDataRequiresLogin` withholds
 * generation data from them, without `metaSelect` (each image's full `meta`), every other `include`
 * kept. The feed then answers `meta: null`, as it does when nobody asked for it.
 */
export function imageFeedInputForViewer<T extends { include: string[] }>(
  input: T,
  {
    user,
    features,
  }: { user?: unknown; features: { generationDataRequiresLogin?: boolean } | null | undefined }
): T {
  if (!generationDataSignInRequired({ signedIn: !!user, features })) return input;
  if (!input.include.includes('metaSelect')) return input;
  return { ...input, include: input.include.filter((value) => value !== 'metaSelect') } as T;
}

/**
 * A collection item without image `meta`: an image item's own, an article item's cover's. Other
 * item types carry none.
 */
export function withoutCollectionItemMeta<I extends { type: string; data: unknown }>(item: I): I {
  if (item.type === 'image')
    return { ...item, data: withoutImageMetaIf(true, item.data as { meta?: unknown }) };
  if (item.type === 'article') {
    const data = item.data as { coverImage?: { meta?: unknown } | null };
    if (data.coverImage)
      return { ...item, data: { ...data, coverImage: withoutImageMetaIf(true, data.coverImage) } };
  }
  return item;
}

/** A profile's cover images (shown, default and SFW) without their `meta`. */
export function withoutProfileCoverMeta<
  P extends {
    coverImage?: { meta?: unknown } | null;
    defaultCoverImage?: { meta?: unknown } | null;
    sfwCoverImage?: { meta?: unknown } | null;
  }
>(profile: P): P {
  return {
    ...profile,
    coverImage: profile.coverImage && withoutImageMetaIf(true, profile.coverImage),
    defaultCoverImage:
      profile.defaultCoverImage && withoutImageMetaIf(true, profile.defaultCoverImage),
    sfwCoverImage: profile.sfwCoverImage && withoutImageMetaIf(true, profile.sfwCoverImage),
  };
}

type ExternalMeta = {
  source?: { name?: string; homepage?: string };
  referenceUrl?: string;
  createUrl?: string;
};

/**
 * The part of an image's generation data every viewer may see, signed in or not: its tools and
 * techniques, its external source (name, homepage, reference and create links) and its verified
 * remix sources. Built field by field from the full read, so a field added there never reaches
 * this one. Not in it: the prompt, negative prompt, settings, resources, and the external
 * service's free-form `details`. The key sets are pinned by `image.router.generation-data-viewer.test.ts`.
 */
export function toPublicProcessData<T, U>(full: {
  tools: T[];
  techniques: U[];
  external?: ExternalMeta;
  remixOfIds: number[];
}) {
  const { external } = full;
  return {
    tools: full.tools,
    techniques: full.techniques,
    external: external
      ? {
          source: external.source,
          referenceUrl: external.referenceUrl,
          createUrl: external.createUrl,
        }
      : undefined,
    remixOfIds: full.remixOfIds,
  };
}

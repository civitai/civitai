import { useEffect, useRef } from 'react';
import type { MediaType } from '~/shared/utils/prisma/enums';
import Head from 'next/head';
import { getEdgeUrl } from '~/client-utils/cf-images-utils';
import { getIsSafeBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import { resolveMetaHref } from '~/components/Meta/canonical';
import { ogImageUrl } from '~/components/Meta/og-image-url';
import { useCurrentDomainHref } from '~/hooks/useCurrentDomainHref';
import { useAppContext } from '~/providers/AppProvider';
import { useBrowserRouter } from '~/components/BrowserRouter/BrowserRouterProvider';
import { create } from 'zustand';
import { env } from '~/env/client';
import { serializeJsonLd } from '@civitai/shared/json-ld';

// Meta stacking context - only the topmost (latest mounted) Meta renders its tags.
// When a dialog mounts its own Meta, it automatically suppresses the page's Meta.
// When the dialog unmounts, the page's Meta becomes active again.
let nextMetaId = 0;
const useMetaStack = create<{ stack: number[] }>(() => ({ stack: [] }));

function pushMeta(id: number) {
  useMetaStack.setState((state) =>
    state.stack.includes(id) ? state : { stack: [...state.stack, id] }
  );
}

function popMeta(id: number) {
  useMetaStack.setState((state) => ({ stack: state.stack.filter((x) => x !== id) }));
}

function useMetaLevel() {
  const idRef = useRef<number>();
  if (idRef.current === undefined) idRef.current = nextMetaId++;

  const id = idRef.current;

  useEffect(() => {
    pushMeta(id);
    return () => popMeta(id);
  }, [id]);

  // During SSR, effects don't run so the stack is empty. Always render on the server
  // since dialogs (the only source of stacked Meta) don't exist during SSR.
  const isTop = useMetaStack(
    (state) => state.stack.length === 0 || state.stack[state.stack.length - 1] === id
  );
  return isTop;
}

type MetaBaseProps<TImage> = {
  title?: string;
  description?: string;
  /** What link previews read (og:/twitter: tags) when it differs from what the page shows. */
  linkPreview?: { title?: string; description?: string };
  schema?: object;
  /** Emitted as its own JSON-LD block, so `Gated`'s paywall augmentation of
   *  `schema` can't reach in and attach entity properties to the crumb list. */
  breadcrumb?: object;
  images?: TImage | TImage[] | null;
  ogEndpoint?: string;
  /** Serve the og card from the host being viewed: for cards that /api/og draws by host. */
  ogOnViewedHost?: boolean;
  keywords?: string | string[];
  ogType?: 'website' | 'article' | 'profile' | 'video.other';
} & MetaImageUrlProps;

// og:image and twitter:image are read by crawlers and link unfurlers that never see the page's
// rating gate, so a raw image URL carries its rating and is emitted only when safe-rated.
type MetaImageUrlProps =
  | { imageUrl?: never; imageNsfwLevel?: never }
  | { imageUrl: string; imageNsfwLevel: number };

export type MetaProps<TImage> = MetaBaseProps<TImage> &
  (
    | { deIndex: boolean; canonical?: string; alternate?: string }
    | { deIndex?: never; canonical: string; alternate?: string }
  );

export function Meta<TImage extends { nsfwLevel: number; url: string; type?: MediaType }>({
  title,
  description,
  linkPreview,
  schema,
  breadcrumb,
  deIndex,
  canonical,
  alternate,
  images,
  imageUrl,
  imageNsfwLevel,
  ogEndpoint,
  ogOnViewedHost,
  keywords,
  ogType = 'website',
}: MetaProps<TImage>) {
  const toViewedHost = useCurrentDomainHref();
  const previewTitle = linkPreview?.title ?? title;
  const previewDescription = linkPreview?.description ?? description;
  const _images = images ? ([] as TImage[]).concat(images) : undefined;
  const _image = _images?.find((image) => getIsSafeBrowsingLevel(image.nsfwLevel));
  const _imageProps =
    _image?.type === 'video' ? { anim: false, transcode: true, optimized: true } : {};
  const _fallbackImageUrl = _image
    ? getEdgeUrl(_image.url, { width: 1200, ..._imageProps })
    : Number.isInteger(imageNsfwLevel) && getIsSafeBrowsingLevel(imageNsfwLevel as number)
    ? imageUrl
    : undefined;
  const _ogImageUrl = ogEndpoint
    ? ogOnViewedHost
      ? toViewedHost(ogImageUrl(ogEndpoint))
      : ogImageUrl(ogEndpoint)
    : _fallbackImageUrl;
  const { query } = useBrowserRouter();
  const hasDialogParam = !!(query as Record<string, unknown>)?.dialog;
  const { canIndex } = useAppContext();
  const stringifiedKeywords = Array.isArray(keywords) ? keywords.join(', ') : keywords;

  const isTop = useMetaLevel();

  if (!isTop) return null;

  return (
    <Head>
      {title && (
        <>
          <title>{title}</title>
          <meta name="title" content={title} />
        </>
      )}
      {previewTitle && (
        <>
          <meta property="og:title" content={previewTitle} />
          <meta property="twitter:title" content={previewTitle} />
        </>
      )}
      {description && <meta name="description" content={description} />}
      {previewDescription && (
        <>
          <meta property="og:description" content={previewDescription} />
          <meta property="twitter:description" content={previewDescription} />
        </>
      )}
      {stringifiedKeywords && <meta name="keywords" content={stringifiedKeywords} />}
      <meta property="og:type" content={ogType} />
      <meta property="twitter:card" content="summary_large_image" />
      {_ogImageUrl && (
        <>
          <meta property="og:image" content={_ogImageUrl} />
          {ogEndpoint && (
            <>
              <meta property="og:image:width" content="1200" />
              <meta property="og:image:height" content="630" />
            </>
          )}
          <meta property="twitter:image" content={_ogImageUrl} />
          <meta name="robots" content="max-image-preview:large" />
        </>
      )}
      {(deIndex || !canIndex || hasDialogParam) && (
        <meta name="robots" content="noindex,nofollow" />
      )}
      {canonical && (
        <link rel="canonical" href={resolveMetaHref(canonical, env.NEXT_PUBLIC_BASE_URL ?? '')} />
      )}
      {alternate && (
        <link rel="alternate" href={resolveMetaHref(alternate, env.NEXT_PUBLIC_BASE_URL ?? '')} />
      )}
      {schema && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(schema) }}
          key="product-schema"
        />
      )}
      {breadcrumb && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(breadcrumb) }}
          key="breadcrumb-schema"
        />
      )}
    </Head>
  );
}

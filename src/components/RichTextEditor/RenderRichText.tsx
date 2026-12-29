// import { generateJSON } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { renderToReactElement } from '@tiptap/static-renderer';
import clsx from 'clsx';
import dynamic from 'next/dynamic';
import React, { useMemo, useRef } from 'react';
import { TypographyStylesWrapper } from '~/components/TypographyStylesWrapper/TypographyStylesWrapper';
import { TextStyleKit } from '@tiptap/extension-text-style';
import { ConsentBlockedEmbed } from '~/components/Consent/ConsentBlockedEmbed';
import { useThirdPartyConsent } from '~/components/Consent/consent.context';
import { RenderHtml } from '~/components/RenderHtml/RenderHtml';
import { EdgeMediaComponent } from '~/components/TipTap/EdgeMediaNode';
import {
  GuardedBodyMedia,
  type BodyImageGuard,
} from '~/components/RichTextEditor/GuardedBodyMedia';
import { extractCloudflareUuid } from '~/utils/article-helpers';
import { parseImageAlign, parseImageWidth } from '~/shared/tiptap/image-width';
import classes from './RichTextEditorComponent.module.scss';
import { CustomHeading } from '~/shared/tiptap/custom-heading.node';
import { EdgeMediaNode } from '~/shared/tiptap/edge-media.node';
import { SizedImage } from '~/shared/tiptap/sized-image.node';
import { MentionNode } from '~/components/TipTap/MentionNode';
import mentionClasses from '~/components/TipTap/MentionNode.module.scss';
import { mentionHref } from '~/components/RenderHtml/mention-href';
import { InstagramNode } from '~/components/TipTap/InstagramNode';
import { StrawPollNode } from '~/components/TipTap/StrawPollNode';
import { CustomYoutubeNode } from '~/shared/tiptap/custom-youtube-node';
import { TimestampNode } from '~/shared/tiptap/timestamp.node';
import { LocalTimestamp } from '~/components/LocalTimestamp/LocalTimestamp';
import { MentionHoverCard } from '~/components/UserAvatar/MentionHoverCard';
import { BlurbNode } from '~/shared/tiptap/blurb.node';
import { EmbedNode, embedIframeAttrs } from '~/shared/tiptap/embed.node';
import { isAllowedPlayerUrl } from '~/shared/utils/embed-providers';
import { useMaybeAppContext } from '~/providers/AppProvider';
import { isJumboBlock, StickerNode } from '~/shared/tiptap/sticker.node';
import { STICKER_SIZE } from '~/shared/utils/sticker-token';
import { Sticker } from '~/components/Sticker/Sticker';
import { StickerProvider } from '~/components/Sticker/StickerProvider';
import { TextAlignExtension } from '~/shared/tiptap/text-align';
import { articleBlockExtensions } from '~/shared/tiptap/article-blocks';
import { markdownTableExtensions } from '~/shared/tiptap/markdown-table';
import { CivitaiEmbedNode } from '~/shared/tiptap/civitai-embed.node';
import { collectCivitaiEmbedIds } from '~/shared/tiptap/civitai-embed.utils';
import { CivitaiEmbedProvider } from '~/components/CivitaiEmbed/CivitaiEmbedProvider';
import { useCurrentDomainHref } from '~/hooks/useCurrentDomainHref';
import { removeSpoilers, sanitizeBlurbInterior } from '~/utils/html-sanitize-helpers';
import { SpoilerBlockNode, SpoilerMark } from '~/shared/tiptap/spoiler.node';
import {
  SpoilerBlock,
  SpoilerRunNode,
  SpoilerText,
  groupSpoilerRuns,
} from '~/components/RichTextEditor/RichTextSpoiler';
import { AD_SLOT, AdSlotNode, insertAdSlots } from '~/components/RichTextEditor/ad-slots';

// The feed cards are heavy and most articles hold none.
const CivitaiEmbedBlock = dynamic(() =>
  import('~/components/CivitaiEmbed/CivitaiEmbedBlock').then((m) => m.CivitaiEmbedBlock)
);

/** Must cover every node and mark in `tiptapExtensions`; RenderRichText.browser.test.tsx pins it. */
export const renderExtensions = [
  StarterKit.configure({ heading: false }),
  CustomHeading,
  TextStyleKit,
  EdgeMediaNode,
  SizedImage.configure({ inline: true }),
  CustomYoutubeNode,
  InstagramNode,
  MentionNode,
  StrawPollNode,
  TimestampNode,
  BlurbNode,
  EmbedNode,
  TextAlignExtension,
  CivitaiEmbedNode,
  SpoilerMark,
  SpoilerBlockNode,
  SpoilerRunNode,
  StickerNode,
  ...articleBlockExtensions,
  ...markdownTableExtensions,
  AdSlotNode,
];

type JsonNode = {
  marks?: { type?: string; attrs?: Record<string, unknown> }[];
  content?: JsonNode[];
  [key: string]: unknown;
};

function collectStickerIds(node: JsonNode): number[] {
  const id = node.type === 'sticker' && Number((node.attrs as { id?: unknown } | undefined)?.id);
  return [...(id ? [id] : []), ...(node.content ?? []).flatMap(collectStickerIds)];
}

function rewriteLinkMarks(node: JsonNode, rewrite: (href: string) => string): JsonNode {
  if (!node || typeof node !== 'object') return node;
  const next = { ...node };
  if (Array.isArray(node.marks))
    next.marks = node.marks.map((mark) =>
      mark?.type === 'link' && typeof mark.attrs?.href === 'string'
        ? { ...mark, attrs: { ...mark.attrs, href: rewrite(mark.attrs.href) } }
        : mark
    );
  if (Array.isArray(node.content))
    next.content = node.content.map((child) => rewriteLinkMarks(child, rewrite));
  return next;
}

export function RenderRichText({
  content,
  fallbackHtml,
  className,
  imageGuard,
  loopVideos,
  adSlot,
}: {
  content: Record<string, any>;
  fallbackHtml?: string;
  className?: string;
  /** Article bodies: guard each image and video by its scanned level. Omitted, media renders bare. */
  imageGuard?: BodyImageGuard;
  /** Article bodies: a body video loops once played. */
  loopVideos?: boolean;
  /** Article bodies: rendered at section ends. Keep its identity stable; it is a memo dependency. */
  adSlot?: React.ReactElement;
}) {
  const { allowed } = useThirdPartyConsent();
  const contentRef = useRef<HTMLDivElement>(null);
  const toCurrentDomain = useCurrentDomainHref();
  const embedIds = useMemo(() => collectCivitaiEmbedIds(content), [content]);
  const stickerIds = useMemo(() => collectStickerIds(content), [content]);
  const host = useMaybeAppContext()?.host;
  const imagesByUrl = useMemo(
    () => new Map(imageGuard?.images.map((image) => [image.url, image])),
    [imageGuard?.images]
  );
  const guardNsfwLevel = imageGuard?.nsfwLevel;
  const memoized = useMemo(() => {
    // Content images are linked by Cloudflare uuid: a media node's url is one, an img's src holds one.
    const guard = (
      urlKey: string,
      { size, align }: { size?: unknown; align?: unknown },
      media: React.ReactElement
    ) => (
      <GuardedBodyMedia
        linked={imagesByUrl.get(urlKey)}
        urlKey={urlKey}
        fallbackNsfwLevel={guardNsfwLevel ?? 0}
        size={parseImageWidth(size)}
        align={parseImageAlign(align)}
      >
        {media}
      </GuardedBodyMedia>
    );
    try {
      const el = renderToReactElement({
        content: groupSpoilerRuns(
          rewriteLinkMarks(adSlot ? insertAdSlots(content) : content, toCurrentDomain)
        ) as typeof content,
        extensions: renderExtensions,
        options: {
          nodeMapping: {
            media: ({ node }) => {
              const attrs = node.attrs as any;
              if (guardNsfwLevel === undefined)
                return <EdgeMediaComponent {...attrs} loop={loopVideos} />;
              return guard(
                attrs.url ?? '',
                attrs,
                <EdgeMediaComponent {...attrs} size={null} align={null} loop={loopVideos} />
              );
            },
            ...(guardNsfwLevel !== undefined && {
              image: ({ node }) => {
                const { src, alt, title } = node.attrs as Record<string, string | null>;
                return guard(
                  extractCloudflareUuid(src ?? '') ?? src ?? '',
                  node.attrs,
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={src ?? undefined} alt={alt ?? undefined} title={title ?? undefined} />
                );
              },
            }),
            // The same profile link RenderHtml gives a comment mention, so MentionHoverCard still
            // validates it. Inside an author's link it stays a span: an <a> in an <a> is invalid
            // HTML, and the browser splits it apart on parse.
            mention: ({ node }) => {
              const { id, label } = node.attrs as { id?: string; label?: string };
              const Tag = node.marks.some((m) => m.type.name === 'link') ? 'span' : 'a';
              return (
                <Tag
                  href={Tag === 'a' ? mentionHref({ id, label }) : undefined}
                  className={mentionClasses.mention}
                  data-type="mention"
                  data-id={id}
                  data-label={label}
                >
                  @{label ?? id}
                </Tag>
              );
            },
            timestamp: ({ node }) => (
              <LocalTimestamp value={node.attrs.value} style={node.attrs.style} />
            ),
            sticker: ({ node, parent }) => {
              const id = Number(node.attrs.id);
              if (!id) return null;
              const jumbo = !!parent && isJumboBlock(parent);
              return (
                <span data-type="sticker" data-id={id} data-label={node.attrs.slug}>
                  <Sticker
                    cosmeticId={id}
                    size={jumbo ? STICKER_SIZE.jumbo : STICKER_SIZE.inline}
                  />
                </span>
              );
            },
            // The static renderer's default output puts `node.attrs.text` in as an escaped text
            // child, but it's markup (bold/italic/link/code) meant to render as such. The string
            // comes out of the stored article body, which the fan-out writes via raw SQL rather
            // than zod, so this pass — not an assumed upstream one — is what makes injecting it as
            // markup safe. The save gate and the splice apply the same allowlist; this is the
            // third and last place it has to hold.
            blurb: ({ node }) => (
              <div
                data-type="blurb"
                data-id={node.attrs.id}
                dangerouslySetInnerHTML={{
                  __html: sanitizeBlurbInterior(node.attrs.text ?? '', toCurrentDomain),
                }}
              />
            ),
            [AD_SLOT]: () => adSlot ?? null,
            taskItem: ({ node, children }) => (
              <li data-type="taskItem" data-checked={!!node.attrs.checked}>
                <input type="checkbox" checked={!!node.attrs.checked} disabled readOnly />
                <div>{children}</div>
              </li>
            ),
            spoilerRun: ({ children }) => <SpoilerText>{children}</SpoilerText>,
            spoilerBlock: ({ children }) => <SpoilerBlock>{children}</SpoilerBlock>,
            civitaiEmbed: ({ node }) => (
              <CivitaiEmbedBlock items={node.attrs.items} display={node.attrs.display} />
            ),
            embed: ({ node }) => {
              const src = node.attrs.src as string | null;
              const provider = isAllowedPlayerUrl(src);
              if (!src || !provider) return null;
              if (!allowed) return <ConsentBlockedEmbed kind={provider} />;
              const { allowfullscreen, ...attrs } = embedIframeAttrs(provider, src, host);
              return (
                <div data-type="embed" data-provider={provider}>
                  <iframe {...attrs} allowFullScreen={!!allowfullscreen} />
                </div>
              );
            },
            // For unconsented CA visitors, replace third-party embed nodes with a
            // placeholder so the iframe is never inserted in the DOM.
            ...(!allowed && {
              youtube: () => <ConsentBlockedEmbed kind="youtube" />,
              instagram: () => <ConsentBlockedEmbed kind="instagram" />,
              strawPoll: () => <ConsentBlockedEmbed kind="strawpoll" />,
            }),
          },
        },
      });
      // The flag is load-bearing: a legitimate doc can render to `null`, so the element
      // alone can't distinguish "rendered empty" from "threw".
      return { ok: true as const, el };
    } catch {
      // A node or mark type outside `renderExtensions` throws while the doc is built, before
      // `nodeMapping` is ever consulted — so an extra mapping entry cannot absorb it, and
      // with no ErrorBoundary in the tree it blanks the whole page. The schema test keeps stored
      // node types out of here; a throw inside a `nodeMapping` entry still lands here, and the
      // fallback does not apply `imageGuard`.
      return { ok: false as const };
    }
  }, [content, allowed, toCurrentDomain, host, imagesByUrl, guardNsfwLevel, loopVideos, adSlot]);

  if (!memoized.ok)
    // The fallback cannot mask a spoiler, so it leaves spoilers out rather than show them.
    return fallbackHtml ? (
      <RenderHtml html={removeSpoilers(fallbackHtml)} className={className} allowTables />
    ) : null;

  const body = (
    <TypographyStylesWrapper className={clsx(classes.htmlRenderer, className)}>
      <div ref={contentRef}>
        {stickerIds.length ? (
          <StickerProvider ids={stickerIds}>{memoized.el}</StickerProvider>
        ) : (
          memoized.el
        )}
      </div>
      <MentionHoverCard containerRef={contentRef} />
    </TypographyStylesWrapper>
  );
  if (!embedIds.modelIds.length && !embedIds.imageIds.length) return body;

  return (
    <CivitaiEmbedProvider
      // A new article must not inherit the last one's results as "loaded".
      key={`${embedIds.modelIds}|${embedIds.imageIds}|${embedIds.modelVersions.map(
        (v) => v.versionId
      )}`}
      modelIds={embedIds.modelIds}
      imageIds={embedIds.imageIds}
      modelVersions={embedIds.modelVersions}
    >
      {body}
    </CivitaiEmbedProvider>
  );
}

// export function generateJSONServer(html: string, extensions: Extensions): Record<string, any> {
//   const schema = getSchema(extensions);
//   const window = new Window();
//   window.document.body.innerHTML = html;
//   const doc = new window.DOMParser().parseFromString(html, 'text/html');

//   return DOMParser.fromSchema(schema).parse(doc).toJSON();
// }

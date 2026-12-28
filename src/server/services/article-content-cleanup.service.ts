import { isUnfinishedUploadUrl } from '~/server/services/image-url-ownership';
import { isSiteUploadMediaUrl } from '~/server/utils/article-body-media';
import { generateJSON } from '~/server/utils/tiptap-generate-json';
import { tiptapExtensions } from '~/shared/tiptap/extensions';
import { extractCloudflareUuid, type ExtractedMedia } from '~/utils/article-helpers';

type TiptapNode = {
  type: string;
  attrs?: Record<string, unknown>;
  content?: TiptapNode[];
};

/** Extracts all media (images and videos) from article HTML content.
 *  Handles `media` nodes (edge-media), `image` nodes (img tags). */
export function getContentMedia(content: string): ExtractedMedia[] {
  let doc: { content?: TiptapNode[] };
  try {
    doc = generateJSON(content, tiptapExtensions);
  } catch {
    return [];
  }

  const media: ExtractedMedia[] = [];
  const walk = (nodes: TiptapNode[] | undefined) => {
    if (!nodes) return;
    for (const node of nodes) {
      // edge-media nodes: url as written
      if (node.type === 'media' && typeof node.attrs?.url === 'string' && node.attrs.url) {
        const type = node.attrs.type === 'video' ? 'video' : 'image';
        media.push({
          url: node.attrs.url,
          type,
          alt: (node.attrs.filename as string) || undefined,
        });
      }

      // img tags: src is a full URL, needs UUID extraction
      if (node.type === 'image' && typeof node.attrs?.src === 'string' && node.attrs.src) {
        const uuid = extractCloudflareUuid(node.attrs.src);
        if (uuid) {
          media.push({
            url: uuid,
            type: 'image',
            alt: (node.attrs.alt as string) || undefined,
          });
        }
      }

      walk(node.content);
    }
  };
  walk(doc.content);
  return media;
}

/**
 * The media urls of `content` that are not site uploads, which a save may not add and which get no
 * row. An unfinished upload is left to its own refusal.
 */
export function nonUploadContentMediaUrls(content: string) {
  return getContentMedia(content)
    .map((medium) => medium.url)
    .filter((url) => !isSiteUploadMediaUrl(url) && !isUnfinishedUploadUrl(url));
}

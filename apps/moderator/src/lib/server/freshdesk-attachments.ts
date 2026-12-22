import { decodeEntities, HTML_MAX_CHARS } from './html-to-text';

/**
 * The files a customer put on a ticket: the ticket's uploads and the `<img>` inline in its description,
 * and the same two on each of the customer's replies. Pure, so the ticket and conversation reads share
 * one definition.
 *
 * ⚠️ Upload URLs are S3 links signed for 5 minutes, so they are read with the ticket at view time and
 * never stored. Inline `attachment.freshdesk.com` token URLs load without a session.
 */

export type TicketAttachment = {
  url: string;
  name: string;
  /** Bytes; null for an inline image. */
  size: number | null;
  /** `external`: an inline image on a host other than Freshdesk's, linked but never loaded, since loading it tells that host a moderator opened the ticket. */
  kind: 'image' | 'file' | 'external';
  /** An upload, whose link is signed for 5 minutes, rather than an inline image, whose link does not expire. */
  upload: boolean;
  from: 'ticket' | 'customer reply';
  at: string | null;
};

type RawUpload = {
  id?: unknown;
  name?: unknown;
  size?: unknown;
  content_type?: unknown;
  attachment_url?: unknown;
};

const isHttpUrl = (s: string): boolean => {
  try {
    const { protocol } = new URL(s);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
};

/** Freshdesk's inline-image host, or the S3 bucket it serves uploads from. Not any `*.freshdesk.com`: a customer can create a tenant there. */
export const isFreshdeskHosted = (url: string): boolean => {
  const { hostname, pathname } = new URL(url);
  return (
    hostname === 'attachment.freshdesk.com' ||
    (/^s3[.-]([a-z0-9-]+\.)?amazonaws\.com$/.test(hostname) &&
      pathname.startsWith('/cdn.freshdesk.com/'))
  );
};

// Nothing may cross a `<`, which keeps a failed match from rescanning customer HTML (see html-to-text's TAG_RE).
const IMG_TAG_RE = /<img\b(?:"[^"<]*"|'[^'<]*'|[^'"<>])*>/gi;
const SRC_ATTR_RE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** `src` of every `<img>` in `html`, in document order. Only http(s): a `cid:`, `data:` or relative src never reaches an href. */
export function inlineImageUrls(html: string | null | undefined): string[] {
  if (!html) return [];
  const urls: string[] = [];
  for (const [tag] of html.slice(0, HTML_MAX_CHARS).matchAll(IMG_TAG_RE)) {
    const m = SRC_ATTR_RE.exec(tag);
    const url = decodeEntities((m?.[1] ?? m?.[2] ?? '').trim());
    if (isHttpUrl(url)) urls.push(url);
  }
  return urls;
}

/** One message's uploads, then its inline images. */
export function attachmentsOf(
  message: { attachments?: unknown; html?: string | null },
  from: TicketAttachment['from'],
  at: string | null
): TicketAttachment[] {
  const uploads = (Array.isArray(message.attachments) ? (message.attachments as RawUpload[]) : [])
    .filter((a): a is RawUpload & { attachment_url: string } => {
      return typeof a?.attachment_url === 'string' && isHttpUrl(a.attachment_url);
    })
    .map((a) => {
      const type = typeof a.content_type === 'string' ? a.content_type.toLowerCase() : '';
      return {
        url: a.attachment_url,
        name: typeof a.name === 'string' && a.name ? a.name : `attachment-${String(a.id ?? '')}`,
        size: typeof a.size === 'number' && a.size >= 0 ? a.size : null,
        kind: type.startsWith('image/') ? ('image' as const) : ('file' as const),
        upload: true,
        from,
        at,
      };
    });
  const inline = inlineImageUrls(message.html).map((url, i) => ({
    url,
    name: `Inline image ${i + 1}`,
    size: null,
    kind: isFreshdeskHosted(url) ? ('image' as const) : ('external' as const),
    upload: false,
    from,
    at,
  }));
  const seen = new Set<string>();
  return [...uploads, ...inline].filter((a) => !seen.has(a.url) && !!seen.add(a.url));
}

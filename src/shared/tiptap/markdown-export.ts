import type { BlockContent, List, Paragraph, PhrasingContent, RootContent, Table } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';
import { getEdgeUrl } from '~/client-utils/cf-images-utils';
import { getCivitaiEmbedHref, toCivitaiEmbedItem } from '~/shared/tiptap/civitai-embed.utils';

type DocNode = {
  type?: string;
  text?: string;
  attrs?: Record<string, any>;
  marks?: { type: string; attrs?: Record<string, any> }[];
  content?: DocNode[];
};
/** Parses a snippet's stored HTML into a doc. */
type ParseHtml = (html: string) => DocNode;

const processor = unified()
  .use(remarkGfm)
  .use(remarkStringify, { bullet: '-', emphasis: '*', rule: '-' });

const text = (value: string): PhrasingContent => ({ type: 'text', value });
const paragraph = (children: PhrasingContent[]): Paragraph => ({ type: 'paragraph', children });
const link = (url: string): PhrasingContent => ({ type: 'link', url, children: [text(url)] });

function textNode({ text: value = '', marks = [] }: DocNode): PhrasingContent[] {
  const mark = (type: string) => marks.find((m) => m.type === type);
  // Markdown emphasis cannot start or end with a space, so the spaces go outside it.
  const core = value.trim();
  const before = value.slice(0, value.length - value.trimStart().length);
  const after = value.slice(value.trimEnd().length);
  if (!core) return [text(value)];
  let nodes: PhrasingContent[] = [mark('code') ? { type: 'inlineCode', value: core } : text(core)];
  if (mark('superscript') || mark('subscript')) {
    const tag = mark('superscript') ? 'sup' : 'sub';
    nodes = [{ type: 'html', value: `<${tag}>` }, ...nodes, { type: 'html', value: `</${tag}>` }];
  }
  if (mark('strike')) nodes = [{ type: 'delete', children: nodes }];
  if (mark('italic')) nodes = [{ type: 'emphasis', children: nodes }];
  if (mark('bold')) nodes = [{ type: 'strong', children: nodes }];
  const href = mark('link')?.attrs?.href;
  if (href) nodes = [{ type: 'link', url: href, children: nodes as any }];
  if (mark('spoiler')) nodes = [text('||'), ...nodes, text('||')];
  return [...(before ? [text(before)] : []), ...nodes, ...(after ? [text(after)] : [])];
}

function media({ attrs = {} }: DocNode): PhrasingContent[] {
  if (!attrs.url) return [];
  const url = getEdgeUrl(attrs.url, { original: true, type: attrs.type });
  const alt = attrs.filename ?? '';
  return attrs.type === 'video'
    ? [{ type: 'link', url, children: [text(alt || 'Video')] }]
    : [{ type: 'image', url, alt }];
}

function inline(nodes: DocNode[] = []): PhrasingContent[] {
  return nodes.flatMap((node): PhrasingContent[] => {
    switch (node.type) {
      case 'text':
        return textNode(node);
      case 'hardBreak':
        return [{ type: 'break' }];
      case 'mention':
        return [text(`@${node.attrs?.label ?? node.attrs?.id}`)];
      case 'sticker':
        return [text(`:${node.attrs?.slug ?? 'sticker'}:`)];
      case 'timestamp': {
        const date = new Date(node.attrs?.value);
        return Number.isNaN(date.getTime()) ? [] : [text(date.toISOString())];
      }
      case 'image':
        return node.attrs?.src
          ? [{ type: 'image', url: node.attrs.src, alt: node.attrs.alt ?? '' }]
          : [];
      case 'media':
        return media(node);
      default:
        return inline(node.content);
    }
  });
}

function table(node: DocNode): Table {
  return {
    type: 'table',
    children: (node.content ?? []).map((row) => ({
      type: 'tableRow',
      children: (row.content ?? []).map((cell) => ({
        type: 'tableCell',
        // A Markdown cell holds one line.
        children: (cell.content ?? []).flatMap((block, i) => [
          ...(i ? [text(' ')] : []),
          ...inline(block.content ?? [block]).map((n) => (n.type === 'break' ? text(' ') : n)),
        ]),
      })),
    })),
  };
}

function blocks(nodes: DocNode[] = [], parseHtml: ParseHtml): BlockContent[] {
  const inner = (node: DocNode) => blocks(node.content, parseHtml);
  return nodes.flatMap((node): BlockContent[] => {
    const attrs = node.attrs ?? {};
    switch (node.type) {
      case 'paragraph': {
        const children = inline(node.content);
        if (!children.length) return [];
        return [
          paragraph(attrs.variant === 'caption' ? [{ type: 'emphasis', children }] : children),
        ];
      }
      case 'heading':
        return [{ type: 'heading', depth: attrs.level, children: inline(node.content) }];
      case 'blockquote':
      case 'callout':
        return [{ type: 'blockquote', children: inner(node) }];
      case 'codeBlock':
        return [
          {
            type: 'code',
            lang: attrs.language || null,
            value: (node.content ?? []).map((child) => child.text ?? '').join(''),
          },
        ];
      case 'horizontalRule':
        return [{ type: 'thematicBreak' }];
      case 'bulletList':
      case 'orderedList':
      case 'taskList':
        return [
          {
            type: 'list',
            ordered: node.type === 'orderedList',
            start: node.type === 'orderedList' ? attrs.start ?? 1 : null,
            spread: false,
            children: (node.content ?? []).map((item) => ({
              type: 'listItem',
              spread: false,
              checked: item.type === 'taskItem' ? !!item.attrs?.checked : null,
              children: inner(item),
            })),
          } satisfies List,
        ];
      case 'table':
        return [table(node)];
      case 'blurb':
        return attrs.text ? inner(parseHtml(attrs.text)) : [];
      case 'media':
      case 'image': {
        const children = inline([node]);
        return children.length ? [paragraph(children)] : [];
      }
      case 'youtube':
      case 'instagram':
      case 'strawPoll':
      case 'embed':
        return attrs.src ? [paragraph([link(attrs.src)])] : [];
      case 'civitaiEmbed':
        return ((attrs.items ?? []) as unknown[]).flatMap((value) => {
          const item = toCivitaiEmbedItem(value);
          return item ? [paragraph([link(`https://civitai.com${getCivitaiEmbedHref(item)}`)])] : [];
        });
      // Columns, spoiler blocks and anything newer: their content, in order.
      default:
        return inner(node);
    }
  });
}

/** An article body, as the doc `tiptapExtensions` parses, in GitHub-flavored Markdown. */
export function docToMarkdown(
  doc: DocNode,
  { title, parseHtml }: { title?: string; parseHtml: ParseHtml }
) {
  const children: RootContent[] = blocks(doc.content, parseHtml);
  if (title) children.unshift({ type: 'heading', depth: 1, children: [text(title)] });
  return processor.stringify({ type: 'root', children });
}

import { generateJSON } from '@tiptap/html';
import { tiptapExtensions } from '~/shared/tiptap/extensions';
import { docToMarkdown } from '~/shared/tiptap/markdown-export';

const parseHtml = (html: string) => generateJSON(html, tiptapExtensions);

export function articleHtmlToMarkdown(html: string, title?: string) {
  return docToMarkdown(parseHtml(html), { title, parseHtml });
}

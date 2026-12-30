import { escapeHtml } from '@civitai/shared/html-escape';

// Client-safe and dependency-free. Everything is escaped first and only a small, fixed subset of markdown
// is turned back into markup, so user- or model-authored text can be shown with {@html}.

/** `code` and `**bold**` on one escaped line. */
export const basicInline = (text: string) =>
  escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

/**
 * Paragraphs, `#` headings, `-`/`*` and `1.` lists and fenced code blocks; `inline` renders each line of
 * text and must escape it. A fenced block is copied verbatim, so nothing inside one goes through `inline`.
 */
export function renderMarkdownBlocks(text: string, inline: (line: string) => string): string {
  const out: string[] = [];
  const open: {
    list: { tag: 'ul' | 'ol'; items: string[] } | null;
    paragraph: string[];
    fence: string[] | null;
  } = { list: null, paragraph: [], fence: null };

  const flushParagraph = () => {
    if (open.paragraph.length) out.push(`<p>${open.paragraph.map(inline).join('<br>')}</p>`);
    open.paragraph = [];
  };
  const flushList = () => {
    const list = open.list;
    if (list)
      out.push(`<${list.tag}>${list.items.map((i) => `<li>${i}</li>`).join('')}</${list.tag}>`);
    open.list = null;
  };
  const flushFence = () => {
    if (open.fence) out.push(`<pre><code>${escapeHtml(open.fence.join('\n'))}</code></pre>`);
    open.fence = null;
  };

  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (/^\s*```/.test(line)) {
      if (open.fence) flushFence();
      else {
        flushParagraph();
        flushList();
        open.fence = [];
      }
      continue;
    }
    if (open.fence) {
      open.fence.push(line);
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const heading = /^#{1,4}\s+(.*)$/.exec(line);
    if (!line.trim()) {
      flushParagraph();
      flushList();
    } else if (heading) {
      flushParagraph();
      flushList();
      out.push(`<h4>${inline(heading[1])}</h4>`);
    } else if (bullet || numbered) {
      flushParagraph();
      const tag = bullet ? 'ul' : 'ol';
      if (open.list?.tag !== tag) {
        flushList();
        open.list = { tag, items: [] };
      }
      open.list.items.push(inline((bullet ?? numbered)![1]));
    } else {
      flushList();
      open.paragraph.push(line);
    }
  }
  flushFence();
  flushParagraph();
  flushList();
  return out.join('');
}

/** A markdown preview with no links: links stay as text. */
export const renderMarkdown = (text: string) => renderMarkdownBlocks(text, basicInline);

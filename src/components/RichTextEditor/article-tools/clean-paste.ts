import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

const RENAMED: Record<string, string> = { H5: 'h4', H6: 'h4', B: 'strong', I: 'em' };

function rename(element: Element, tag: string) {
  const next = element.ownerDocument.createElement(tag);
  for (const { name, value } of Array.from(element.attributes)) next.setAttribute(name, value);
  next.append(...Array.from(element.childNodes));
  element.replaceWith(next);
  return next;
}

function wrapChildren(element: Element, tag: string) {
  const wrapper = element.ownerDocument.createElement(tag);
  wrapper.append(...Array.from(element.childNodes));
  element.append(wrapper);
}

/**
 * HTML copied from Word, Google Docs, LibreOffice or a web page, with its structure kept (headings,
 * lists, tables, links, bold and the like) and its look dropped: the source's fonts, sizes, colors
 * and spacing would otherwise be stored in the article. Text copied inside the editor is left alone.
 */
export function cleanPastedHtml(html: string) {
  if (html.includes('data-pm-slice')) return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, script, meta, link, title, o\\:p').forEach((el) => el.remove());

  for (const element of Array.from(doc.body.querySelectorAll('*'))) {
    // Word and LibreOffice reference images on the author's own disk.
    if (element.tagName === 'IMG' && !/^https?:/i.test(element.getAttribute('src') ?? '')) {
      element.remove();
      continue;
    }
    const style = (element as HTMLElement).style;
    const weight = style?.fontWeight ?? '';
    // Google Docs wraps a whole paste in <b style="font-weight:normal">.
    if (element.tagName === 'B' && (weight === 'normal' || weight === '400')) {
      element.replaceWith(...Array.from(element.childNodes));
      continue;
    }
    const target = RENAMED[element.tagName] ? rename(element, RENAMED[element.tagName]) : element;
    if (target.tagName === 'SPAN' && style) {
      const heading = !!target.closest('h1, h2, h3, h4');
      if (!heading && (weight === 'bold' || Number(weight) >= 600)) wrapChildren(target, 'strong');
      if (style.fontStyle === 'italic') wrapChildren(target, 'em');
      const line = style.textDecorationLine || style.textDecoration;
      if (line.includes('underline') && !target.closest('a')) wrapChildren(target, 'u');
      if (line.includes('line-through')) wrapChildren(target, 's');
      if (style.verticalAlign === 'super') wrapChildren(target, 'sup');
      if (style.verticalAlign === 'sub') wrapChildren(target, 'sub');
    }
    target.removeAttribute('style');
    target.removeAttribute('class');
  }
  return doc.body.innerHTML;
}

export const CleanPaste = Extension.create({
  name: 'cleanPaste',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('cleanPaste'),
        props: { transformPastedHTML: cleanPastedHtml },
      }),
    ];
  },
});

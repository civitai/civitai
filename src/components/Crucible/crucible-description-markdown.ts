import remarkParse from 'remark-parse';
import { unified, type Processor } from 'unified';
import { isSameSitePath, toOwnRootRelative } from '~/utils/current-domain-href';

// `autolink` (`<https://…>`) too: inside a named link it would nest one anchor in another, and
// bare URLs are linked anyway.
const DISABLED_CONSTRUCTS = [
  'autolink',
  'blockQuote',
  'characterReference',
  'codeFenced',
  'codeIndented',
  'codeText',
  'definition',
  'hardBreakEscape',
  'headingAtx',
  'htmlFlow',
  'htmlText',
  'labelStartImage',
  'list',
  'setextUnderline',
  'thematicBreak',
];

/**
 * Plain text plus `**bold**`, `*italic*`, `[text](url)` and the two-space line end. Every other
 * construct is disabled, so older descriptions (a "- " list, a "# " line, `<b>`, `&amp;`) read as
 * before.
 */
export function remarkCrucibleDescription(this: Processor) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  (data.micromarkExtensions ??= []).push({ disable: { null: DISABLED_CONSTRUCTS } });
}

/** `br` only comes from a line ending in two spaces, which renders as a space, as before. */
export const CRUCIBLE_DESCRIPTION_ELEMENTS = ['p', 'strong', 'em', 'a', 'br'];

/**
 * Where a description link may go: an http(s) URL without credentials, or a path on this site.
 * Our own hosts come back root-relative, so a civitai.red reader stays on .red. `null` for
 * anything else (javascript:, data:, mailto:, a relative path): the link renders as its text.
 */
export function crucibleDescriptionHref(
  href: string | undefined,
  ownHosts: readonly string[]
): { href: string; external: boolean } | null {
  if (!href) return null;
  if (/^https?:\/\//i.test(href)) {
    try {
      const url = new URL(href);
      if (url.username || url.password) return null;
    } catch {
      return null;
    }
  } else if (!isSameSitePath(href)) return null;

  const resolved = toOwnRootRelative(href, ownHosts);
  return { href: resolved, external: !isSameSitePath(resolved) };
}

// Not appListingDescriptionToPlainText: that module's importers are a ledger of app-listing
// surfaces (appListingDescriptionCallSites.test.ts).
type MdNode = { type: string; value?: string; children?: MdNode[] };

function collect(node: MdNode, out: string[]) {
  if (typeof node.value === 'string') out.push(node.value);
  node.children?.forEach((child) => collect(child, out));
  if (node.type === 'paragraph' || node.type === 'break') out.push(' ');
}

/** One line of the description's visible text, for surfaces that show no Markdown. */
export function crucibleDescriptionToPlainText(description: string): string {
  const tree = unified().use(remarkParse).use(remarkCrucibleDescription).parse(description);
  const out: string[] = [];
  collect(tree as MdNode, out);
  return out.join('').replace(/\s+/g, ' ').trim();
}

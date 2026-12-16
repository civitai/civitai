/**
 * Adds link targets to ToS sections at render time, so a link can land on one.
 *
 * Editing a ToS file changes its content hash, which is what `useToSUpdateModal` compares, so an
 * anchor written into the file asks every user to accept the Terms again (or needs an alias in
 * `tosHashOverrideMap`). An id added here changes no text and no hash.
 *
 * Both ToS variants hold these sections, so one id works on every domain. A section the pattern no
 * longer finds gets no id and the link opens at the top: a missing anchor must never block the accept
 * path. `__tests__/rehype-tos-section-ids.test.ts` checks each id lands on its section.
 */
export const TOS_PROHIBITED_CONTENT_ID = 'tos-prohibited-content';
export const TOS_BRIA_FIBO_ID = 'tos-bria-fibo';

type TosSection = {
  id: string;
  /** Matches the text of the list item that opens the section, e.g. "9.6 Content Moderation. …". */
  pattern: RegExp;
  /** Lowercase; tried when nothing matches `pattern`. Short, so a punctuation edit keeps it. */
  introFragment?: string;
};

const sections: TosSection[] = [
  // The ToS files carry this id too; this covers a document that has lost it. Lettered clauses in 9.6
  // differ per domain, so anchor the section.
  {
    id: TOS_PROHIBITED_CONTENT_ID,
    pattern: /^\s*9\.6[\s.]/,
    introFragment: 'expressly prohibited',
  },
  // By title, so a section inserted before it can't move the link onto another clause.
  { id: TOS_BRIA_FIBO_ID, pattern: /^\s*\d+\.\d+\s+Bria FIBO Model Flow-Through Terms/ },
];

const hasId = (node: any, id: string): boolean =>
  node?.properties?.id === id || (node?.children ?? []).some((c: any) => hasId(c, id));

const textOf = (node: any): string => {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  const children = node.children;
  return Array.isArray(children) ? children.map(textOf).join('') : '';
};

/** Gives `id` to the first element, depth-first, that `matches`. Returns whether it found one. */
function tagFirst(tree: any, id: string, matches: (text: string) => boolean): boolean {
  const walk = (node: any): boolean => {
    for (const child of node?.children ?? []) {
      if (child.type === 'element' && matches(textOf(child))) {
        child.properties = { ...child.properties, id };
        return true;
      }
      if (walk(child)) return true;
    }
    return false;
  };
  return walk(tree);
}

export function rehypeTosSectionIds() {
  return (tree: any) => {
    for (const { id, pattern, introFragment } of sections) {
      // The document already names the section — leave it alone rather than tagging a second element.
      if (hasId(tree, id)) continue;
      if (tagFirst(tree, id, (text) => pattern.test(text))) continue;
      if (introFragment)
        tagFirst(
          tree,
          id,
          (text) => text.toLowerCase().includes(introFragment) && text.length < 400
        );
    }
  };
}

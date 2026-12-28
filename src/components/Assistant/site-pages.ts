/** A Pages-router page (`/user/[username]/images`, `/user/account/[[...section]]`) as a path matcher. */
export function pagePattern(page: string): RegExp {
  const body = page
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      if (/^\[\[\.\.\.[^\]]+\]\]$/.test(segment)) return '(?:/.+)?';
      if (/^\[\.\.\.[^\]]+\]$/.test(segment)) return '/.+';
      if (/^\[[^\]]+\]$/.test(segment)) return '/[^/]+';
      return `/${segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
    })
    .join('');
  return new RegExp(`^${body || '/'}$`);
}

const NOT_PAGES = /^\/(_app|_error|_document|404|500|api)(\/|$)/;

/**
 * Whether `path` is a page of this site, by the pages the router knows: null when it cannot tell.
 * `go_to_page` refuses the rest, so a guessed path is an error the assistant reads, not a 404 the
 * user lands on.
 */
export function isSitePage(path: string, pages: readonly string[] | undefined): boolean | null {
  if (!pages?.length) return null;
  const pathname = path.split(/[?#]/)[0]!.replace(/\/+$/, '') || '/';
  return pages.some((page) => !NOT_PAGES.test(page) && pagePattern(page).test(pathname));
}

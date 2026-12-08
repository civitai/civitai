/**
 * What is left of the Node implementation of site search (`POST /api/search/*`): the comic cover
 * rule, which the semantic comic search (`semantic-comic-search.service.ts`) applies to its own hits.
 *
 * The route itself is computed by the Go feed service (apps/feed-go `internal/sitesearch`, DESIGN.md
 * §18); `src/pages/api/search/[...path].ts` forwards to it. Its shaping of comic hits
 * (`shapeComicHit` in `internal/sitesearch/shape.go`) mirrors this function.
 */

export type ComicHit = Record<string, unknown> & {
  coverImageNsfwLevel?: unknown;
  _formatted?: Record<string, unknown>;
};

/**
 * A capped site gets a cover only when every level it carries is inside the cap, stricter than
 * model images (any overlap). An unrated cover counts as outside.
 */
export function shapeComicHit(hit: ComicHit, browsingLevelCap: number | undefined) {
  if (browsingLevelCap === undefined) return hit;
  const level = Number(hit.coverImageNsfwLevel) || 0;
  if (level > 0 && (level & ~browsingLevelCap) === 0) return hit;

  const { coverImageUrl: _url, ...rest } = hit;
  if (rest._formatted) {
    const { coverImageUrl: _formattedUrl, ...formatted } = rest._formatted;
    rest._formatted = formatted;
  }
  return rest;
}

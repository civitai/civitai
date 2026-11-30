import { buildFaviconSvg } from '@civitai/brand';
import type { RequestHandler } from './$types';

// The moderator favicon — the Civitai diamond badge from @civitai/brand with the white "C"
// swapped for an angular two-facet shield, so the mod dashboard tab is told apart from the main
// site's. Prerendered to a static `favicon.svg` at build time, so it costs nothing per request.
export const prerender = true;

const LETTER = /<path fill="#fff" d="[^"]*"\/>/;
const SHIELD =
  '<path fill="#fff" d="M6.4,8.3L10.2,7.1V15.8L6.4,12.1Z"/>' +
  '<path fill="#fff" fill-opacity=".62" d="M10.2,7.1L14,8.3V12.1L10.2,15.8Z"/>';

const badge = buildFaviconSvg();
// Fail the build rather than ship the plain "C" if the brand package changes its letter markup.
if (!LETTER.test(badge)) throw new Error('moderator favicon: could not find the badge letter path');
const FAVICON = badge.replace(LETTER, SHIELD);

export const GET: RequestHandler = () =>
  new Response(FAVICON, {
    headers: {
      'content-type': 'image/svg+xml',
      'cache-control': 'public, max-age=604800, immutable',
    },
  });

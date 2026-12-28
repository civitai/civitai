import { buildFaviconSvg } from '@civitai/brand';
import type { RequestHandler } from './$types';

export const prerender = true;

const FAVICON = buildFaviconSvg();

export const GET: RequestHandler = () =>
  new Response(FAVICON, {
    headers: {
      'content-type': 'image/svg+xml',
      'cache-control': 'public, max-age=604800, immutable',
    },
  });

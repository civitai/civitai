import type { RequestHandler } from './$types';

// Unauthenticated liveness probe for the deployment; touches nothing.
export const GET: RequestHandler = () =>
  new Response('ok', { headers: { 'cache-control': 'no-store' } });

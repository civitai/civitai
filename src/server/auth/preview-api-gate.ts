import type { NextApiRequest, NextApiResponse } from 'next';
import { getServerAuthSession, isPreviewApiRefused } from '~/server/auth/get-server-auth-session';
import { isDevDatabasePreview } from '~/server/auth/preview-access';

/** The body of the 403 a preview answers a refused API request with. */
export const PREVIEW_API_REFUSED_BODY = { error: 'This preview environment is restricted.' };

/**
 * Dev-database previews only: answers 403 when the preview gate refuses the request (signed out, or a
 * user without access), and returns true (the caller stops). The decision is the session layer's
 * (`getServerAuthSession` on an `/api/` request), so this only resolves the session (memoized on the
 * request for the route) and reads the outcome. Anywhere else it does nothing and resolves nothing.
 */
export async function refusePreviewApiRequest(
  req: NextApiRequest,
  res: NextApiResponse
): Promise<boolean> {
  if (!isDevDatabasePreview()) return false;
  await getServerAuthSession({ req, res, scope: 'defer' });
  if (!isPreviewApiRefused(req)) return false;
  res.statusCode = 403;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(JSON.stringify(PREVIEW_API_REFUSED_BODY));
  return true;
}

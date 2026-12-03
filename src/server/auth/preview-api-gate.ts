import type { NextApiRequest, NextApiResponse } from 'next';
import { getServerAuthSession, isPreviewApiRefused } from '~/server/auth/get-server-auth-session';
import { isDevDatabasePreview } from '~/server/auth/preview-access';

/** The body of the 403 a preview answers a refused API request with. */
export const PREVIEW_API_REFUSED_BODY = { error: 'This preview environment is restricted.' };

/**
 * Dev-database previews only: answers 403 and returns true when the preview gate refuses the request.
 * Elsewhere a no-op.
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

import type { NextApiRequest, NextApiResponse } from 'next';
import { instrumentApiResponse } from '~/server/prom/http-errors';
import { getApiAuthSession } from '~/server/auth/api-auth-session';
import { getCustomPutUrl, getImageUploadBackend } from '~/utils/s3-utils';
import { randomUUID } from 'crypto';
import { registerMediaLocation } from '~/server/services/storage-resolver';
import { trackImageUpload } from '~/server/services/image-upload-action.service';
import {
  recordUploadKeyOwner,
  withholdUnrecordedUploadKey,
} from '~/server/services/image-url-ownership';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { isUploadMediaMimeType } from '~/shared/constants/mime-types';
import { logUploadContentType, mimeTypeFromFilename } from '~/server/utils/upload-content-type';
import { withPreviewApiGate } from '~/server/auth/preview-api-gate';

/** Seconds the presigned PUT stays valid. */
export const IMAGE_UPLOAD_PUT_EXPIRES_IN = 60 * 60;

async function imageUpload(req: NextApiRequest, res: NextApiResponse) {
  // 5xx attribution: bypasses the endpoint wrappers, so its 500s were
  // counter-blind. Listener-only (res.once('finish')); no behavior change.
  instrumentApiResponse(req, res);
  const session = await getApiAuthSession(
    { req, res },
    { whenBanned: 'refuse', scope: { scope: TokenScope.MediaWrite }, insufficient: 'refuse' }
  );
  if (session === false) return;
  const userId = session?.user?.id;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const imageKey = randomUUID();
  // Recorded before the key is presigned, so a refusal (when on) hands out no usable key.
  if (withholdUnrecordedUploadKey(res, await recordUploadKeyOwner(imageKey, userId))) return;
  const { s3, bucket, backend } = await getImageUploadBackend();
  // Only a type the client itself sent is signed: a signed type the client then does not send
  // fails the PUT, so a type derived here (from the filename) is logged, never signed.
  const sent: unknown = req.body?.contentType;
  const declared = typeof sent === 'string' && sent ? sent : undefined;
  const contentType = isUploadMediaMimeType(declared) ? declared : undefined;
  const derived = mimeTypeFromFilename(req.body?.filename);
  if (declared && !contentType)
    logUploadContentType({ route: 'presign', reason: 'unlisted', userId, key: imageKey, declared });
  if (declared && derived && declared !== derived)
    logUploadContentType({
      route: 'presign',
      reason: 'mismatch',
      userId,
      key: imageKey,
      declared,
      derived,
    });
  const result = await getCustomPutUrl(bucket, imageKey, s3, {
    expiresIn: IMAGE_UPLOAD_PUT_EXPIRES_IN,
    contentType,
  });

  // Register in storage-resolver (fire-and-forget)
  registerMediaLocation(imageKey, backend, 0);
  trackImageUpload(req, res, result.key, userId);

  res.status(200).json({
    id: result.key,
    uploadURL: result.url,
  });
}

export default withPreviewApiGate(imageUpload);

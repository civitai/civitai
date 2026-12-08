import { randomUUID } from 'crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { instrumentApiResponse } from '~/server/prom/http-errors';
import { getMimeTypeFromExt, isUploadMediaMimeType } from '~/shared/constants/mime-types';
import { getApiAuthSession } from '~/server/auth/api-auth-session';
import { getMultipartPutUrl, getImageUploadBackend } from '~/utils/s3-utils';
import { registerMediaLocation } from '~/server/services/storage-resolver';
import { trackImageUpload } from '~/server/services/image-upload-action.service';
import {
  recordUploadKeyOwner,
  withholdUnrecordedUploadKey,
} from '~/server/services/image-url-ownership';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { logUploadContentType } from '~/server/utils/upload-content-type';
import { withPreviewApiGate } from '~/server/auth/preview-api-gate';

async function imageUploadMultipart(req: NextApiRequest, res: NextApiResponse) {
  // 5xx attribution: bypasses the endpoint wrappers, so its 500s were
  // counter-blind. Listener-only (res.once('finish')); no behavior change.
  instrumentApiResponse(req, res);
  try {
    const session = await getApiAuthSession(
      { req, res },
      { whenBanned: 'refuse', scope: { scope: TokenScope.MediaWrite }, insufficient: 'refuse' }
    );
    if (session === false) return;
    const userId = session?.user?.id;
    if (!userId || session.user?.muted) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const imageKey = randomUUID();
    // Recorded before the key is presigned, so a refusal (when on) hands out no usable key.
    if (withholdUnrecordedUploadKey(res, await recordUploadKeyOwner(imageKey, userId))) return;

    const imageMime: string | undefined = req.body.mimeType;
    const fileExt: string | undefined = req.body.filename?.split('.').pop();

    // `||`: an empty mimeType is absent, so it falls back to the extension.
    const mimeType = imageMime || (fileExt ? getMimeTypeFromExt(fileExt) : undefined);
    if (!isUploadMediaMimeType(mimeType))
      logUploadContentType({
        route: 'multipart',
        reason: 'unlisted',
        userId,
        key: imageKey,
        declared: imageMime,
        stored: mimeType,
      });

    const { s3, bucket, backend } = await getImageUploadBackend();
    const result = await getMultipartPutUrl(imageKey, req.body.size, s3, bucket, mimeType);

    // Register in storage-resolver (fire-and-forget)
    registerMediaLocation(imageKey, backend, req.body.size ?? 0);
    trackImageUpload(req, res, imageKey, userId);

    res.status(200).json({ ...result, backend });
  } catch (error) {
    const e = error as Error;
    return res.status(500).json({ error: e.message });
  }
}

export default withPreviewApiGate(imageUploadMultipart);

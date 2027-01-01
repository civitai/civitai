import * as z from 'zod';
import { getRequestCredential } from '~/server/auth/request-credential';
import { PG_INT4_MAX } from '~/server/common/constants';
import { getCreatorImageCollections } from '~/server/services/creator-image-collections.service';
import { apiBrowsingLevel } from '~/server/utils/browsing-level';
import {
  AuthedEndpoint,
  handleEndpointError,
  sendRestRateLimited,
} from '~/server/utils/endpoint-helpers';
import { checkPublicApiRateLimit } from '~/server/utils/public-api-rate-limit';
import { hasScope, TokenScope } from '~/shared/constants/token-scope.constants';

const positiveId = z.int().positive().max(PG_INT4_MAX);
const cursorSchema = z.strictObject({
  imageId: positiveId,
  collectionId: positiveId.optional(),
});
const querySchema = z.strictObject({
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.int().min(1).max(100))
    .prefault('100'),
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,160}$/)
    .optional(),
});

export default AuthedEndpoint(
  async (req, res, user) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const credential = getRequestCredential(req);
    if (
      credential.subject?.type !== 'oauth' ||
      !hasScope(credential.tokenScope, TokenScope.CreatorCollectionsRead)
    )
      return res.status(403).json({ error: 'CreatorCollectionsRead OAuth permission is required' });

    const query = querySchema.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: 'Invalid query' });

    let cursor: z.infer<typeof cursorSchema> | undefined;
    if (query.data.cursor) {
      try {
        cursor = cursorSchema.parse(
          JSON.parse(Buffer.from(query.data.cursor, 'base64url').toString())
        );
      } catch {
        return res.status(400).json({ error: 'Invalid cursor' });
      }
    }

    const rate = await checkPublicApiRateLimit({
      req,
      family: 'creator-image-collections',
      userId: user.id,
    });
    if (!rate.allowed) return sendRestRateLimited(res, 'Retry shortly', rate.rateLimit);

    try {
      const { items, next } = await getCreatorImageCollections({
        creatorId: user.id,
        browsingLevel: apiBrowsingLevel(req),
        limit: query.data.limit,
        cursor,
      });
      return res.json({
        items,
        nextCursor: next ? Buffer.from(JSON.stringify(next)).toString('base64url') : null,
      });
    } catch (cause) {
      return handleEndpointError(res, cause);
    }
  },
  ['GET'],
  { scope: { scope: TokenScope.CreatorCollectionsRead } }
);

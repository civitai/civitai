import * as z from 'zod';
import { getRequestCredential } from '~/server/auth/request-credential';
import { PG_INT4_MAX } from '~/server/common/constants';
import { getCollectionFollowerReader } from '~/server/services/collection-followers.service';
import {
  AuthedEndpoint,
  handleEndpointError,
  sendRestRateLimited,
} from '~/server/utils/endpoint-helpers';
import { checkPublicApiRateLimit } from '~/server/utils/public-api-rate-limit';
import { hasScope, TokenScope } from '~/shared/constants/token-scope.constants';

const idParam = z
  .string()
  .regex(/^[1-9]\d{0,9}$/)
  .transform(Number)
  .pipe(z.int().max(PG_INT4_MAX));
const querySchema = z.strictObject({
  id: idParam,
  cursor: idParam.optional(),
});

export default AuthedEndpoint(
  async (req, res, user) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const credential = getRequestCredential(req);
    if (
      credential.subject?.type !== 'oauth' ||
      !hasScope(credential.tokenScope, TokenScope.CreatorCollectionFollowersRead)
    ) {
      return res
        .status(403)
        .json({ error: 'CreatorCollectionFollowersRead OAuth permission is required' });
    }

    const query = querySchema.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: 'Invalid collection ID or cursor' });

    const rate = await checkPublicApiRateLimit({
      req,
      family: 'creator-collection-followers',
      userId: user.id,
    });
    if (!rate.allowed)
      return sendRestRateLimited(res, 'Rate limit exceeded, please retry shortly.', rate.rateLimit);

    try {
      const followers = await getCollectionFollowerReader(query.data.id, user.id);
      const [followerCount, page] = await Promise.all([
        followers.count(),
        followers.list(query.data.cursor),
      ]);
      return res.status(200).json({
        followerCount,
        items: page.items,
        nextCursor: page.nextCursor ?? null,
      });
    } catch (error) {
      return handleEndpointError(res, error);
    }
  },
  ['GET'],
  { scope: { scope: TokenScope.CreatorCollectionFollowersRead } }
);

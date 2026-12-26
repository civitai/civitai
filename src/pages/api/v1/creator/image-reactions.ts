import * as z from 'zod';
import { getRequestCredential } from '~/server/auth/request-credential';
import { getCreatorImageReactions } from '~/server/services/creator-image-reactions.service';
import { IMAGE_REACTOR_TYPES } from '~/server/services/image-reactors.service';
import {
  AuthedEndpoint,
  handleEndpointError,
  sendRestRateLimited,
} from '~/server/utils/endpoint-helpers';
import { checkPublicApiRateLimit } from '~/server/utils/public-api-rate-limit';
import { hasScope, TokenScope } from '~/shared/constants/token-scope.constants';

const int32 = z.number().int().min(-2147483648).max(2147483647);
const cursorSchema = z.strictObject({
  imageId: int32.positive(),
  after: z.strictObject({ userId: int32, reaction: z.enum(IMAGE_REACTOR_TYPES) }).optional(),
});
const querySchema = z.strictObject({
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .optional(),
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
      !hasScope(credential.tokenScope ?? 0n, TokenScope.CreatorReactionsRead)
    )
      return res.status(403).json({ error: 'CreatorReactionsRead OAuth permission is required' });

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
      family: 'creator-image-reactions',
      userId: user.id,
    });
    if (!rate.allowed) return sendRestRateLimited(res, 'Retry shortly', rate.rateLimit);

    try {
      const { items, next } = await getCreatorImageReactions(
        user.id,
        query.data.limit ?? 100,
        cursor
      );
      return res.json({
        items,
        nextCursor: next ? Buffer.from(JSON.stringify(next)).toString('base64url') : null,
      });
    } catch (cause) {
      return handleEndpointError(res, cause);
    }
  },
  ['GET'],
  { scope: { scope: TokenScope.CreatorReactionsRead } }
);

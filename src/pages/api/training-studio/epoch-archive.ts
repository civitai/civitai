import {
  claimArchiveAttempts,
  createStudioEpochArchive,
  STUDIO_EPOCH_ARCHIVE_RATE_LIMIT,
} from '~/server/services/training-studio-epoch-archive.service';
import { studioEpochArchiveSchema } from '~/server/schema/training-studio-epoch-archive.schema';
import { AuthedEndpoint, handleEndpointError } from '~/server/utils/endpoint-helpers';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import { allowTrainingStudio } from '~/server/utils/training-studio-access';

export const config = { api: { bodyParser: { sizeLimit: '256kb' } } };

// Both Studio surfaces reach this through the Studio's server, so it is gated like dataset-rating,
// not as standalone-only.
export default AuthedEndpoint(
  async (req, res, user) => {
    if (!(await allowTrainingStudio(req, res, user, { pageFlag: false }))) return;
    res.setHeader('Cache-Control', 'no-store');

    try {
      const input = studioEpochArchiveSchema.safeParse(req.body);
      if (!input.success) return res.status(400).json({ error: 'Invalid archive request.' });
      await claimArchiveAttempts(input.data.parts.length, () =>
        claimRateLimitAttempt({
          rules: STUDIO_EPOCH_ARCHIVE_RATE_LIMIT.rules,
          keyName: STUDIO_EPOCH_ARCHIVE_RATE_LIMIT.key,
          user,
          req,
        })
      );
      return res.json(
        await createStudioEpochArchive({
          ...input.data,
          userId: user.id,
          isModerator: !!user.isModerator,
        })
      );
    } catch (e) {
      return handleEndpointError(res, e);
    }
  },
  ['POST']
);

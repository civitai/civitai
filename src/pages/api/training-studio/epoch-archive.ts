import {
  createStudioEpochArchive,
  STUDIO_EPOCH_ARCHIVE_RATE_LIMIT,
} from '~/server/services/training-studio-epoch-archive.service';
import { studioEpochArchiveSchema } from '~/server/schema/training-studio-epoch-archive.schema';
import { AuthedEndpoint, handleEndpointError } from '~/server/utils/endpoint-helpers';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import {
  allowTrainingStudio,
  isStandaloneStudioAllowed,
} from '~/server/utils/training-studio-access';

export const config = { api: { bodyParser: { sizeLimit: '256kb' } } };

/**
 * The standalone Training Studio's "download all" checkpoint zips, on the site's orchestrator
 * credential like its auto-label. POST { workflowId, parts } → the archives, one per part.
 */
export default AuthedEndpoint(
  async (req, res, user) => {
    if (!(await allowTrainingStudio(req, res, user, { pageFlag: false }))) return;
    if (!(await isStandaloneStudioAllowed(user)))
      return res
        .status(403)
        .json({ error: "Archives aren't available on this account right now." });
    res.setHeader('Cache-Control', 'no-store');

    try {
      const input = studioEpochArchiveSchema.safeParse(req.body);
      if (!input.success) return res.status(400).json({ error: 'Invalid archive request.' });
      const record = await claimRateLimitAttempt({
        rules: STUDIO_EPOCH_ARCHIVE_RATE_LIMIT.rules,
        keyName: STUDIO_EPOCH_ARCHIVE_RATE_LIMIT.key,
        user,
        req,
      });
      await record();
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

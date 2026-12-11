import { mayDownloadModelVersion } from '~/server/services/file.service';
import { getQuantShares } from '~/server/services/quant-share.service';
import { isQuantStudioOn } from '~/server/services/quant-studio.service';
import { MixedAuthEndpoint, handleEndpointError } from '~/server/utils/endpoint-helpers';

/** The quants shared on a version's page, for a caller Quant Studio is on for who may download it. */
export default MixedAuthEndpoint(async (req, res, user) => {
  const modelVersionId = Number(req.query.id);
  if (!Number.isInteger(modelVersionId) || modelVersionId < 1)
    return res.status(400).json({ error: 'Invalid id' });
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    if (!user || !(await isQuantStudioOn(user))) return res.status(200).json([]);
    if (!(await mayDownloadModelVersion(modelVersionId, user))) return res.status(200).json([]);
    return res.status(200).json(await getQuantShares(modelVersionId));
  } catch (error) {
    return handleEndpointError(res, error);
  }
});

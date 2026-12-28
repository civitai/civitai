import { removeQuantShare } from '~/server/services/quant-share.service';
import { AuthedEndpoint, handleEndpointError } from '~/server/utils/endpoint-helpers';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/** Removes a shared quant from its version's page: the model's creator or a moderator. */
export default AuthedEndpoint(
  async (req, res, user) => {
    const id = Number(req.query.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid id' });
    try {
      await removeQuantShare({ id, user });
      return res.status(200).json({ id });
    } catch (error) {
      return handleEndpointError(res, error);
    }
  },
  ['DELETE'],
  { scope: { scope: TokenScope.ModelsWrite } }
);

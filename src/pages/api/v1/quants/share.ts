import * as z from 'zod';
import { shareQuant } from '~/server/services/quant-share.service';
import { AuthedEndpoint, handleEndpointError } from '~/server/utils/endpoint-helpers';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const schema = z.object({ workflowId: z.string().min(1).max(128) });

/** Shares a finished quant of the caller's on its source version's page. Body: `{ workflowId }`. */
export default AuthedEndpoint(
  async (req, res, user) => {
    const input = schema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'workflowId is required' });
    try {
      return res
        .status(200)
        .json(await shareQuant({ workflowId: input.data.workflowId, user, req }));
    } catch (error) {
      return handleEndpointError(res, error);
    }
  },
  ['POST'],
  { scope: { scope: TokenScope.ModelsWrite } }
);

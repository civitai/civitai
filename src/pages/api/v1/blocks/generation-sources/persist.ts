import { withAxiom } from '@civitai/next-axiom';

import { withBlockScope } from '~/server/middleware/block-scope.middleware';
import { handlePersistGenerationSource } from '~/server/services/blocks/generation-source-persist.handler';

export const config = { api: { bodyParser: { sizeLimit: '4kb' } } };

export const baseHandler = withAxiom((req, res) => handlePersistGenerationSource(req, res));

export default withBlockScope(baseHandler, {
  endpoint: 'generation_source_persist',
  requiredScope: 'ai:write:budgeted',
  admitDelegate: true,
  // An agent calls this server to server with no Origin; the bearer block token is the authority.
  allowOpaqueOrigin: true,
});

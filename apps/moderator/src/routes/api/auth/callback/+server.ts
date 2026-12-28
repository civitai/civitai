import { spokeCallback } from '@civitai/auth';
import { logToAxiom } from '$lib/server/axiom';
import { clientAddress } from '$lib/server/request-meta';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, url, getClientAddress }) =>
  spokeCallback(request, {
    clientIp: clientAddress(getClientAddress),
    onEvent: (outcome, detail) =>
      void logToAxiom({
        type: 'info',
        name: 'auth-flow',
        step: 'callback',
        outcome,
        host: url.host,
        ...detail,
      }),
  });

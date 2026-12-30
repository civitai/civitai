import { DEFAULT_KNOWLEDGE_REGISTRY, knowledgeReadParams } from '@civitai/shared/civbot-knowledge';
import { env } from '~/env/client';
import { PublicEndpoint } from '~/server/utils/endpoint-helpers';
import { outboundFetchWhileOpen, pipeResponseBody } from '~/server/utils/fetch-timeout';

// A read streams until the registry says it is live; none takes long.
const READ_TIMEOUT_MS = 30_000;

export const config = { api: { responseLimit: false } };

/**
 * CivBot's knowledge reads, on the site's own origin: the registry sends browsers no CORS headers.
 * Forwards only the reads `knowledgeReadParams` allows, the public help documents and personas.
 */
export default PublicEndpoint(
  async (req, res) => {
    const query = Object.entries(req.query).flatMap(([key, value]) =>
      (Array.isArray(value) ? value : [value ?? '']).map((one): [string, string] => [key, one])
    );
    const forwarded = knowledgeReadParams(query);
    if (!forwarded) return res.status(400).json({ error: 'Not a knowledge read' });

    const registry = (env.NEXT_PUBLIC_KNOWLEDGE_REGISTRY_URL || DEFAULT_KNOWLEDGE_REGISTRY).replace(
      /\/$/,
      ''
    );
    const response = await outboundFetchWhileOpen(res, `${registry}/subscribe?${forwarded}`, {
      timeoutMs: READ_TIMEOUT_MS,
    });
    if (!response) return res.status(502).json({ error: 'The registry did not answer' });

    res.status(response.status);
    res.setHeader('Content-Type', response.headers.get('content-type') ?? 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
    if (!response.body) return res.end();
    await pipeResponseBody(response.body, res);
  },
  ['GET']
);

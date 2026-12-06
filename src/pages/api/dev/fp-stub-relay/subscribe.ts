// DO NOT MERGE. The FP live read preview demo's stand-in relay (`GET /subscribe`), as an SSE answer.
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  fpDemoStubAnswer,
  isFpDemoStubEnabled,
} from '~/server/services/feature-pages/demo-stub-relay';

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!isFpDemoStubEnabled() || req.method !== 'GET') return res.status(404).end();
  const query = new URL(req.url ?? '/', 'http://stub').searchParams;
  const entities = fpDemoStubAnswer(query);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  for (const entity of entities)
    res.write(`event: upsert\ndata: ${JSON.stringify({ entity })}\n\n`);
  res.end('event: live\ndata: {}\n\nevent: end\ndata: {}\n\n');
}

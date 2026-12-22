import { QUANT_LICENSE_FILES } from '@civitai/shared/quant-license';
import type { NextApiRequest, NextApiResponse } from 'next';
import { describe, expect, it } from 'vitest';
import handler from '~/pages/api/quant-studio/license/[file]';

async function get(file: string) {
  const headers = new Map<string, unknown>();
  const answer = { status: 200, body: undefined as unknown, headers };
  const res = {
    headersSent: false,
    statusCode: 200,
    setHeader: (name: string, value: unknown) => headers.set(name.toLowerCase(), value),
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    status: (code: number) => ((answer.status = code), res),
    json: (body: unknown) => ((answer.body = body), res),
    send: (body: unknown) => ((answer.body = body), res),
    end: () => res,
    on: () => res,
    once: () => res,
  };
  const req = { method: 'GET', query: { file }, headers: {}, cookies: {}, url: '/' };
  await handler(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return answer;
}

describe('GET /api/quant-studio/license/[file]', () => {
  it.each(Object.keys(QUANT_LICENSE_FILES))('serves %s as a text download', async (file) => {
    const { status, body, headers } = await get(file);
    expect(status).toBe(200);
    expect(headers.get('content-disposition')).toContain('attachment');
    expect(String(body)).toMatch(/license/i);
    expect(String(body).length).toBeGreaterThan(5000);
  });

  it.each(['../tos', 'constructor', 'nope'])('answers 404 for %s', async (file) => {
    expect((await get(file)).status).toBe(404);
  });
});

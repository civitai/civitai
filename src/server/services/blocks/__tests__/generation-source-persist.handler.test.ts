import { describe, expect, it, vi } from 'vitest';
import {
  handlePersistGenerationSource,
  type PersistGenerationSourceDeps,
} from '~/server/services/blocks/generation-source-persist.handler';

async function call(blockClaims: Record<string, unknown> | undefined) {
  const persist = vi.fn<PersistGenerationSourceDeps['persist']>(async () => ({ id: 'src_1' }));
  const json = vi.fn<(body: unknown) => void>();
  const res = { status: vi.fn((_code: number) => ({ json })), setHeader: vi.fn() };
  await handlePersistGenerationSource(
    {
      method: 'POST',
      headers: {},
      body: { workflowId: 'wf_1', imageIndex: 0 },
      blockClaims,
    } as never,
    res as never,
    { persist }
  );
  return { status: res.status.mock.calls[0]?.[0], body: json.mock.calls[0]?.[0], persist };
}

describe('handlePersistGenerationSource', () => {
  it('persists for a delegate token, as its subject', async () => {
    const claims = { mintOrigin: 'delegate', sub: 'user:42' };
    const { status, body, persist } = await call(claims);
    expect([status, body]).toEqual([200, { id: 'src_1' }]);
    expect(persist).toHaveBeenCalledWith(claims, 42, { workflowId: 'wf_1', imageIndex: 0 });
  });

  it.each([
    ['a page token', { mintOrigin: 'page', sub: 'user:42' }],
    ['a runner token', { mintOrigin: 'runner', sub: 'user:42' }],
    ['no claims', undefined],
  ])('refuses %s', async (_label, claims) => {
    const { status, persist } = await call(claims);
    expect(status).toBe(401);
    expect(persist).not.toHaveBeenCalled();
  });
});

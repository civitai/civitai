import { describe, expect, it } from 'vitest';
import { classifyRecipeRunsReply } from '~/server/services/blocks/recipe-runs.client';

// The reply shapes and status meanings are portable-data docs/contracts/platform-wire.md § 7.2.
describe('classifyRecipeRunsReply', () => {
  const urn = 'urn:data.civitai.com:recipe-runs/runs/abc';

  it('treats a held record as success, so a resend after a lost reply does not loop', () => {
    expect(
      classifyRecipeRunsReply(200, {
        ok: true,
        urn,
        record: { status: 'requested' },
        unchanged: true,
      })
    ).toEqual({ kind: 'unchanged', urn, record: { status: 'requested' } });
    expect(classifyRecipeRunsReply(200, { ok: true, urn, record: {} })).toMatchObject({
      kind: 'written',
    });
  });

  it('never retries a 409: the platform already holds a different answer', () => {
    expect(classifyRecipeRunsReply(409, { code: 'verdict_exists' })).toEqual({
      kind: 'conflict',
      status: 409,
      code: 'verdict_exists',
    });
  });

  it('retries a 5xx and a 200 that is not the success shape, but not other 4xx', () => {
    expect(classifyRecipeRunsReply(503, { code: 'writes_off' })).toMatchObject({ kind: 'retry' });
    expect(classifyRecipeRunsReply(502, null)).toMatchObject({ kind: 'retry', code: null });
    expect(classifyRecipeRunsReply(200, { ok: false })).toMatchObject({ kind: 'retry' });
    expect(classifyRecipeRunsReply(401, { code: 'invalid_token' })).toMatchObject({
      kind: 'refused',
      code: 'invalid_token',
    });
  });
});

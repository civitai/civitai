import { describe, expect, it, vi } from 'vitest';

import { buzzRouter } from '~/server/routers/buzz.router';
import { runEnforceTokenScope } from '~/server/services/oauth/enforce-token-scope';
import { TokenScope } from '~/shared/constants/token-scope.constants';

type ProcedureMeta = Parameters<typeof runEnforceTokenScope>[0]['meta'];

function metaOf(name: string): ProcedureMeta {
  const procedures = (
    buzzRouter as unknown as { _def: { procedures: Record<string, { _def: { meta?: unknown } }> } }
  )._def.procedures;
  const found = procedures[name];
  if (!found) throw new Error(`buzz.${name} not found`);
  return found._def.meta as ProcedureMeta;
}

function callWithToken(name: string, tokenScope: bigint) {
  const next = vi.fn(async () => ({ ok: true }));
  const run = () =>
    runEnforceTokenScope({
      ctx: { tokenScope, apiKeyId: 7, subject: { type: 'apiKey', id: 7 }, user: { id: 42 } },
      meta: metaOf(name),
      path: `buzz.${name}`,
      next,
    });
  return { run, next };
}

const CLAIMS = ['claim', 'claimDailyBoostReward', 'claimWatchedAdReward'];

describe('buzz claim mutations — token scope', () => {
  it.each(CLAIMS)('buzz.%s refuses a token with only BuzzRead', (name) => {
    const { run, next } = callWithToken(name, TokenScope.BuzzRead);
    expect(run).toThrow(/required scope/i);
    expect(next).not.toHaveBeenCalled();
  });

  it.each(CLAIMS)('buzz.%s accepts a token with UserWrite', async (name) => {
    const { run, next } = callWithToken(name, TokenScope.UserWrite);
    await run();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('balance reads still accept a BuzzRead-only token', async () => {
    const { run, next } = callWithToken('getClaimStatus', TokenScope.BuzzRead);
    await run();
    expect(next).toHaveBeenCalledTimes(1);
  });
});

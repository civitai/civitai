import type { AnyTRPCProcedure, AnyTRPCRouter } from '@trpc/server';
import { describe, expect, it } from 'vitest';
import { routers } from '~/server/routers/loaders';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * Every procedure that asks for an opt-in scope (a bit `Full` does not hold) refuses a Full OAuth
 * token or system key: the credential must be granted the bit itself. Walks every router the app registers, so a new
 * procedure is covered the day it lands.
 */

type Meta = { requiredScope?: bigint; anyOfScopes?: readonly bigint[] } | undefined;

const outsideFull = (scope: bigint) => (scope & ~TokenScope.Full) !== 0n;

/** Whether a Full token can satisfy no scope this meta accepts. */
function needsOptInBit(meta: Meta) {
  if (meta?.requiredScope !== undefined) return outsideFull(meta.requiredScope);
  if (meta?.anyOfScopes) return meta.anyOfScopes.every(outsideFull);
  return false;
}

const fullOauth = {
  acceptableOrigin: true,
  user: { id: 42, isModerator: true, onboarding: 0xffff, muted: false },
  apiKeyId: 5,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'third-party-app' },
  tokenScope: TokenScope.Full,
  req: { headers: {} },
  res: { setHeader: () => undefined },
  cache: { edgeTTL: 0 },
  features: {},
  track: undefined,
};

const fullSystemKey = {
  ...fullOauth,
  apiKeyId: 7,
  apiKeyType: 'System',
  subject: { type: 'apiKey', id: 7 },
};

async function optInProcedures() {
  const found: { path: string; procedure: AnyTRPCProcedure }[] = [];
  for (const [key, load] of Object.entries(routers)) {
    const loaded = (await (load as () => Promise<AnyTRPCRouter>)()) as AnyTRPCRouter;
    for (const [path, procedure] of Object.entries(
      loaded._def.procedures as Record<string, AnyTRPCProcedure>
    )) {
      if (needsOptInBit(procedure._def.meta as Meta))
        found.push({ path: `${key}.${path}`, procedure });
    }
  }
  return found;
}

describe('a Full app token is refused wherever an opt-in scope is required', () => {
  it.each([
    ['a Full OAuth token', fullOauth],
    ['a Full system key', fullSystemKey],
  ])('refuses %s on every such procedure', async (_label, ctx) => {
    const procedures = await optInProcedures();
    // Positive control: the walk saw the opt-in procedures (the App Blocks ones alone are 30+).
    expect(procedures.length).toBeGreaterThan(20);

    const passed: string[] = [];
    for (const { path, procedure } of procedures) {
      const error = await procedure({
        ctx,
        path,
        type: procedure._def.type,
        getRawInput: async () => undefined,
        input: undefined,
        signal: undefined,
        batchIndex: 0,
      } as never).then(
        () => undefined,
        (e: unknown) => e
      );
      const { code, message } = (error ?? {}) as { code?: string; message?: string };
      if (code !== 'FORBIDDEN' || !/required scope/i.test(message ?? '')) passed.push(path);
    }
    expect(passed).toEqual([]);
  });
});

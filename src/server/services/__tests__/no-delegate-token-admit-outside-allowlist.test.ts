import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * A delegate agent's block token reaches only what an agent driving one app needs: its storage,
 * workflow estimate / submit / poll, and keeping a finished output as a private generation source.
 * `verifyBlockToken` refuses it unless the caller opts in with `admitDelegate` (pinned in
 * `block-scope.middleware.test.ts`), so every other token-bearing route and procedure refuses it.
 * Every non-test line naming `admitDelegate` is counted here per file, so a new admitter changes a
 * count. Widening what a delegate token can do is a design change: make it there first, then here.
 */
const LEDGER: Record<string, number> = {
  // the claim doc, the wrapper option and its doc, the verifier option and its refusal
  'src/server/middleware/block-scope.middleware.ts': 5,
  // the wrapper's parameter (default and type) and pass-through, the resolver option and pass-through
  'src/server/services/blocks/block-bridge-auth.service.ts': 5,
  // the shared-storage resolver: `admitDelegate: false`
  'src/server/routers/apps-shared.router.ts': 1,
  // the per-user storage resolver
  'src/server/services/apps/app-storage.service.ts': 1,
  // the storage route's internal twin (app-data-go's forwarded writes), which mirrors its options
  'src/server/services/apps/doc-store-internal-route.ts': 1,
  // pollWorkflow, estimateWorkflow, submitWorkflow
  'src/server/routers/blocks.router.ts': 3,
  // the REST routes an agent calls
  'src/pages/api/v1/blocks/storage/[[...path]].ts': 1,
  'src/pages/api/v1/blocks/workflows/estimate.ts': 1,
  'src/pages/api/v1/blocks/workflows/poll.ts': 1,
  'src/pages/api/v1/blocks/workflows/submit.ts': 1,
  'src/pages/api/v1/blocks/generation-sources/persist.ts': 1,
};

/** The tRPC procedures that admit a delegate token. Any other procedure refuses it. */
const ADMITTING_PROCEDURES = ['pollWorkflow', 'estimateWorkflow', 'submitWorkflow'];

function mentions(): Record<string, number> {
  const out = execFileSync(
    'git',
    ['grep', '--untracked', '-c', 'admitDelegate', '--', 'src', 'packages', 'apps'],
    { encoding: 'utf8' }
  );
  const counts: Record<string, number> = {};
  for (const line of out.split('\n').filter(Boolean)) {
    const at = line.lastIndexOf(':');
    const file = line.slice(0, at);
    if (/(\.test\.|__tests__\/)/.test(file)) continue;
    counts[file] = Number(line.slice(at + 1));
  }
  return counts;
}

describe('delegate block tokens are admitted only where an agent driving one app needs them', () => {
  it('every non-test mention of admitDelegate is in the ledger, at its count', () => {
    expect(mentions()).toEqual(LEDGER);
  });

  it.each(ADMITTING_PROCEDURES)('blocks.router admits it inside %s', (procedure) => {
    const src = readFileSync('src/server/routers/blocks.router.ts', 'utf8');
    const start = src.indexOf(`  ${procedure}: publicProcedure`);
    expect(start).toBeGreaterThan(-1);
    const rest = src.slice(start + 1);
    const nextProc = rest.search(/\n {2}\w+: \w+Procedure\b/);
    expect(nextProc).toBeGreaterThan(-1);
    expect(rest.slice(0, nextProc)).toMatch(/admitDelegate: true/);
  });

  it('every delegate submit makes one orchestrator attempt', () => {
    // Code only, as below. Each `markDelegateSubmitted` follows the `submitWorkflow` call it
    // records; that call must spread `delegateSubmitAttempts`, or a retried 5xx could create a
    // workflow the delegate ledger never counts.
    const code = readFileSync('src/server/routers/blocks.router.ts', 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    const marks = [...code.matchAll(/await markDelegateSubmitted\(/g)].map((m) => m.index!);
    expect(marks).toHaveLength(3);
    for (const at of marks) {
      const before = code.slice(0, at);
      const call = before.slice(before.lastIndexOf('await submitWorkflow({'));
      expect(call).toMatch(/\.\.\.delegateSubmitAttempts\(reservation\)/);
    }
  });

  it('the shared-storage resolver refuses it', () => {
    // Code only: a comment saying `admitDelegate: false` must not keep this green.
    const code = readFileSync('src/server/routers/apps-shared.router.ts', 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(code).toMatch(/admitDelegate: false/);
  });
});

import { isSessionOrFullUserKey, type BearerCredential } from '~/server/auth/full-user-credential';
import { createFallbackDedup } from '~/server/logging/devalue-fallback-log';
import { logToAxiom } from '~/server/logging/client';

type ViewerNarrowedContext = BearerCredential & {
  apiKeyId?: number | null;
  user?: { isModerator?: boolean | null } | null;
  appBlocksAuthorSubject?: { isModerator?: boolean | null } | null;
};

// Behind the scope check only the procedures a credential may call reach this, so the key set is small.
const dedup = createFallbackDedup({ windowMs: 60_000, maxSize: 1000 });

/**
 * Temporary: counts tRPC calls whose viewer keeps a moderator flag without a session or a
 * full-scope personal key (`spared`), beside calls from a moderator whose flag that credential
 * already withheld (`control`, which shows the event reaches the dataset). Logs the procedure
 * path and credential class only. Remove with the change that narrows the tRPC viewer.
 */
export function logViewerNarrowed(ctx: ViewerNarrowedContext, path: string, now = Date.now()) {
  const kind = ctx.user?.isModerator
    ? 'spared'
    : ctx.appBlocksAuthorSubject?.isModerator
    ? 'control'
    : undefined;
  if (!kind || isSessionOrFullUserKey(ctx)) return;
  if (!dedup.shouldLog(`${kind}:${path}`, now)) return;
  logToAxiom({
    name: 'trpc-viewer-narrowed',
    type: 'info',
    payload: {
      kind,
      path,
      credentialClass: ctx.subject?.type === 'oauth' ? 'oauth' : ctx.apiKeyType ?? 'apiKey',
    },
  });
}

import { ACTOR_ACTIONS, ACTOR_SIGNATURE_HEADERS, type ModActionName } from '@civitai/moderation';
import { verifySignedRequest } from '@civitai/shared/request-signing';
import { env } from '$env/dynamic/private';
import { logAxiomError } from '../axiom';

export type ActorSignatureCheck = { ok: true } | { ok: false };

/**
 * An ACTOR_ACTION names its acting moderator in the body, so it is accepted only as the main app signed
 * it with MOD_ACTOR_SIGNING_KEY: over this method, path, timestamp and these exact body bytes. With the
 * key unset nothing can be verified, so the action runs and each call logs an error until it is set.
 */
export function checkActorSignature(args: {
  action: string;
  request: Request;
  path: string;
  body: Uint8Array;
  nowSeconds?: number;
}): ActorSignatureCheck {
  if (!ACTOR_ACTIONS.has(args.action as ModActionName)) return { ok: true };
  const key = (env.MOD_ACTOR_SIGNING_KEY ?? '').trim();
  if (!key) {
    void logAxiomError(new Error('mod action actor not verified: no signing key configured'), {
      event: 'mod action actor unverified',
      action: args.action,
    });
    return { ok: true };
  }
  const result = verifySignedRequest({
    secrets: [key],
    method: args.request.method,
    path: args.path,
    timestamp: args.request.headers.get(ACTOR_SIGNATURE_HEADERS.timestamp),
    signature: args.request.headers.get(ACTOR_SIGNATURE_HEADERS.signature),
    body: args.body,
    nowSeconds: Math.floor(args.nowSeconds ?? Date.now() / 1000),
  });
  return { ok: result.ok };
}

import { ACTOR_ACTIONS, ACTOR_SIGNATURE_HEADERS, type ModActionName } from '@civitai/moderation';
import { verifySignedRequest } from '@civitai/shared/request-signing';
import { env } from '$env/dynamic/private';
import { logAxiomError } from '../axiom';
import { credentialsWithValue } from '../webhook-endpoint';

export type ActorSignatureCheck = { ok: true } | { ok: false; status: 401 | 503; message: string };

const NOT_CONFIGURED = {
  ok: false,
  status: 503,
  message: 'MOD_ACTOR_SIGNING_KEY is not configured on this deployment.',
} as const;

/**
 * An ACTOR_ACTION names its acting moderator in the body, so it is accepted only as the main app signed
 * it with MOD_ACTOR_SIGNING_KEY: over this method, path, timestamp and these exact body bytes. Fails
 * closed: with the key unset, or set to a value an inbound bearer credential also holds (whose every
 * holder could then sign as any moderator), these actions answer 503.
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
  const shared = credentialsWithValue(key);
  if (!key || shared.length > 0) {
    const reason = key
      ? `MOD_ACTOR_SIGNING_KEY shares its value with ${shared.join(', ')}`
      : 'MOD_ACTOR_SIGNING_KEY is not configured';
    void logAxiomError(new Error(reason), {
      event: 'mod action actor key unconfigured',
      action: args.action,
    });
    return NOT_CONFIGURED;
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
  return result.ok
    ? { ok: true }
    : { ok: false, status: 401, message: 'This action must carry a valid caller signature.' };
}

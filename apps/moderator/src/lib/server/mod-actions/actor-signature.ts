import { ACTOR_ACTIONS, ACTOR_SIGNATURE_HEADERS, type ModActionName } from '@civitai/moderation';
import { verifySignedRequest } from '@civitai/shared/request-signing';
import { env } from '$env/dynamic/private';
import { logAxiomError } from '../axiom';
import { credentialsWithValue } from '../webhook-endpoint';

export type ActorSignatureCheck = { ok: true } | { ok: false; status: 401 | 503; message: string };

const NOT_CONFIGURED = {
  ok: false,
  status: 503,
  message: 'MOD_ACTOR_SIGNING_KEY is not usable on this deployment.',
} as const;

/**
 * An ACTOR_ACTION names its acting moderator in the body, so it is accepted only as the main app signed
 * it with MOD_ACTOR_SIGNING_KEY (over this method, path, timestamp and these exact body bytes). Fails
 * closed (503) when the key is unset or equals an inbound credential, whose holders could otherwise
 * sign as any moderator.
 */
export function checkActorSignature(args: ActorSignatureArgs): ActorSignatureCheck {
  if (!ACTOR_ACTIONS.has(args.action as ModActionName)) return { ok: true };
  return verifyActorSignature(args);
}

type ActorSignatureArgs = {
  /** Names the request in the refusal logs. */
  action: string;
  request: Request;
  path: string;
  body: Uint8Array;
  nowSeconds?: number;
};

/** As checkActorSignature, for a route that names its acting moderator outside /api/mod/[action]. */
export function verifyActorSignature(args: ActorSignatureArgs): ActorSignatureCheck {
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
  const signature = args.request.headers.get(ACTOR_SIGNATURE_HEADERS.signature);
  const result = verifySignedRequest({
    secrets: [key],
    method: args.request.method,
    path: args.path,
    timestamp: args.request.headers.get(ACTOR_SIGNATURE_HEADERS.timestamp),
    signature,
    body: args.body,
    nowSeconds: Math.floor(args.nowSeconds ?? Date.now() / 1000),
  });
  if (result.ok) return { ok: true };
  // A refusal throws an HttpError, which SvelteKit never logs: this line is the only record of it.
  void logAxiomError(new Error('mod action caller signature refused'), {
    event: 'mod action actor signature refused',
    action: args.action,
    reason: signature ? result.code : 'unsigned',
  });
  return { ok: false, status: 401, message: 'This action must carry a valid caller signature.' };
}

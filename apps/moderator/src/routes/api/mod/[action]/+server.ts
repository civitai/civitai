import { error, json } from '@sveltejs/kit';
import { modActionResponse } from '@civitai/moderation';
import type { RequestHandler } from './$types';
import { WebhookEndpoint } from '$lib/server/webhook-endpoint';
import { modActions } from '$lib/server/mod-actions/registry';
import { checkActorSignature } from '$lib/server/mod-actions/actor-signature';

// Ingress the main app POSTs to for mutations the spoke owns. Which credential may call which action is
// CREDENTIAL_SCOPE's (`webhook-endpoint.ts`); an ACTOR_ACTION must also carry the main app's signature.
export const POST: RequestHandler = WebhookEndpoint(async ({ params, request, url }) => {
  // Object.hasOwn so a params.action of `__proto__`/`constructor` can't resolve to an inherited member.
  if (!Object.hasOwn(modActions, params.action))
    throw error(404, `unknown action: ${params.action}`);
  const action = modActions[params.action];

  const raw = new Uint8Array(await request.arrayBuffer());
  const signature = checkActorSignature({
    action: params.action,
    request,
    path: url.pathname,
    body: raw,
  });
  if (!signature.ok) error(signature.status, signature.message);
  let body: unknown = null;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    // not JSON: the schema refuses null below
  }
  const parsed = action.schema.safeParse(body);
  if (!parsed.success) throw error(400, parsed.error.message);

  try {
    const result = await action.handler(parsed.data);
    return json(modActionResponse(result));
  } catch (e) {
    // A handler can reject a request with a 4xx (e.g. a conflicting moderation verdict); pass that status
    // through. Anything else is a genuine server fault → 500.
    const status = (e as { status?: number }).status;
    // A refused form comes back with every field's problem, so the page can show them together. The
    // messages are fixed strings; none quotes what was submitted.
    // A refusal worded for the person filing is marked `public`; the page shows it as written.
    const err = e as { fieldErrors?: Record<string, string>; public?: boolean };
    if (err.public && typeof status === 'number' && status >= 400 && status < 500)
      return json(
        { message: (e as Error).message, public: true, fieldErrors: err.fieldErrors },
        { status }
      );
    if (typeof status === 'number' && status >= 400 && status < 500)
      throw error(status, (e as Error).message);
    throw e;
  }
});

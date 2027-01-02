import { z } from 'zod';
import { error, json, type RequestEvent } from '@sveltejs/kit';
import { requireAccess } from './access';
import { SEND_A_TOKEN, tokenMay } from './webhook-endpoint';
import { verifyActorSignature } from './mod-actions/actor-signature';
import type { EndpointDoc } from './api-guard';

// ENDPOINT DEFINITIONS — one declaration per HTTP method, replacing a hand-written `_doc` beside a
// hand-rolled validation block that could disagree with it:
//
//   export const POST = defineWebhookEndpoint({
//     summary: 'Save the edited prose as the next policy version.',
//     input: z.object({ policy: z.string().min(1).describe('The policy prose.') }),
//     handler: async ({ policy }) => ({ saved: true }),
//   });
//
// The schema IS the documentation — /xguard/docs reads `spec` off the handler, so a param cannot be
// documented and not validated, or validated and not documented.
//
// One builder per caller rather than one with an `auth` option, because who may call is not a detail
// of an endpoint, it is the first thing about it — and because each needs different things:
//
//   defineWebhookEndpoint — a service holding a general service token. A moderator's browser session
//     is REFUSED, matching the main app's WebhookEndpoint. Nobody is behind the call, so it can
//     attribute nothing, which is what keeps `human_judgement` out of reach.
//   defineCasesReadEndpoint — the case feed's read credential, GET only. Every other token and a
//     session are refused. No user.
//   defineCaseDetailEndpoint — the main app, reading one case for a moderator it names, POST only,
//     signed like an ACTOR_ACTION. No user is attached, so the handler re-checks that moderator's grants.
//   defineCaseActEndpoint — the main app, deciding or reopening a case for a moderator it names, POST
//     only. As above: signed, and the handler re-checks that moderator's grants.
//   defineModRequestsEndpoint — agents asking moderators something and reading the answers. No user.
//   defineEndpoint — a signed-in moderator holding the `page` grant. A token is refused.
//
// There is no separate guard to remember: defining an endpoint is what authenticates it.

/** Set by the builder, never by the author — the catalog reports how an endpoint authenticates. */
export type EndpointAuth =
  | { kind: 'webhook' }
  | { kind: 'cases-read' }
  | { kind: 'case-detail' }
  | { kind: 'case-act' }
  | { kind: 'mod-requests' }
  | { kind: 'session'; page: string };

export type EndpointSpec = {
  auth: EndpointAuth;
  summary: string;
  input?: z.ZodType;
  returns?: string;
  notes?: string[];
};

type Definition<S extends z.ZodType, E extends RequestEvent> = {
  summary: string;
  input?: S;
  returns?: string;
  notes?: string[];
  /** Return a `Response` to control status/headers (201, 202); anything else is serialised as 200 JSON. */
  handler: (input: z.output<S>, event: E) => unknown;
};

async function readBody(event: RequestEvent): Promise<Uint8Array> {
  const hasBody = event.request.method !== 'GET' && event.request.method !== 'HEAD';
  if (!hasBody || event.request.headers.get('content-length') === '0') return new Uint8Array();
  return new Uint8Array(await event.request.arrayBuffer());
}

// Path params win over query, which wins over the body: the path names the resource, so a body field
// that disagrees with it is a caller mistake rather than an override. Query and path values are always
// STRINGS — schemas reading them need `z.coerce`.
function collectInput(event: RequestEvent, raw: Uint8Array): Record<string, unknown> {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    body = undefined; // an unparseable body surfaces as a schema error, not a 500
  }
  return {
    ...(body && typeof body === 'object' ? (body as Record<string, unknown>) : {}),
    ...Object.fromEntries(event.url.searchParams),
    ...event.params,
  };
}

function build<S extends z.ZodType, E extends RequestEvent>(
  def: Definition<S, E>,
  auth: EndpointAuth,
  authenticate: (event: E) => void,
  /** Runs on the exact body bytes, after `authenticate` and before the schema. */
  verifyBody?: (event: E, body: Uint8Array) => void
) {
  const handle = async (event: E) => {
    authenticate(event);
    const bytes = await readBody(event);
    verifyBody?.(event, bytes);
    const raw = collectInput(event, bytes);

    let input = raw as z.output<S>;
    if (def.input) {
      const parsed = def.input.safeParse(raw);
      // Returned rather than thrown so the caller gets the field-level issues; `error()` carries only a
      // message, which for a script is the difference between a fix and a guess.
      if (!parsed.success)
        return json({ error: 'Invalid request', issues: parsed.error.issues }, { status: 400 });
      input = parsed.data as z.output<S>;
    }

    const result = await def.handler(input, event);
    return result instanceof Response ? result : json(result as Record<string, unknown>);
  };

  const spec: EndpointSpec = {
    auth,
    summary: def.summary,
    input: def.input,
    returns: def.returns,
    notes: def.notes,
  };
  return Object.assign(handle, { spec });
}

/** A service token whose scope covers this request; no user. */
export function defineWebhookEndpoint<S extends z.ZodType, E extends RequestEvent>(
  def: Definition<S, E>
) {
  return build(def, { kind: 'webhook' }, (event) => {
    if (event.locals.tokenClient !== 'webhook' || !tokenMay(event)) error(401, SEND_A_TOKEN);
  });
}

/** The case feed's read credential, GET only. No user. */
export function defineCasesReadEndpoint<S extends z.ZodType, E extends RequestEvent>(
  def: Definition<S, E>
) {
  return build(def, { kind: 'cases-read' }, (event) => {
    if (event.locals.tokenClient !== 'cases-read' || !tokenMay(event)) error(401, SEND_A_TOKEN);
  });
}

/** Agents' requests to moderators. No user. */
export function defineModRequestsEndpoint<S extends z.ZodType, E extends RequestEvent>(
  def: Definition<S, E>
) {
  return build(def, { kind: 'mod-requests' }, (event) => {
    if (event.locals.tokenClient !== 'mod-requests' || !tokenMay(event)) error(401, SEND_A_TOKEN);
  });
}

// The moderator id travels in the body, so the bearer alone would let its holder name any moderator.
// The signature covers the path and body only, and collectInput lets the query override the body.
function requireActorSignature(action: string) {
  return (event: RequestEvent, body: Uint8Array) => {
    if (event.url.search) error(400, 'A signed request takes no query string.');
    const signature = verifyActorSignature({
      action,
      request: event.request,
      path: event.url.pathname,
      body,
    });
    if (!signature.ok) error(signature.status, signature.message);
  };
}

/** The main app's case-detail credential and actor signature, POST only. */
export function defineCaseDetailEndpoint<S extends z.ZodType, E extends RequestEvent>(
  def: Definition<S, E>
) {
  return build(
    def,
    { kind: 'case-detail' },
    (event) => {
      if (event.locals.tokenClient !== 'case-detail' || !tokenMay(event)) error(401, SEND_A_TOKEN);
    },
    requireActorSignature('case-detail')
  );
}

/** The main app's case-act credential and actor signature, POST only. */
export function defineCaseActEndpoint<S extends z.ZodType, E extends RequestEvent>(
  def: Definition<S, E>
) {
  return build(
    def,
    { kind: 'case-act' },
    (event) => {
      if (event.locals.tokenClient !== 'case-act' || !tokenMay(event)) error(401, SEND_A_TOKEN);
    },
    requireActorSignature('case-act')
  );
}

/**
 * Moderator-authenticated. `page` is the NAVIGATION path whose grant this endpoint borrows — an endpoint
 * reachable by someone who cannot open the corresponding page is a permission fork waiting to drift.
 */
export function defineEndpoint<S extends z.ZodType, E extends RequestEvent>(
  def: Definition<S, E> & { page: string }
) {
  return build(def, { kind: 'session', page: def.page }, (event) => {
    // A token is refused rather than ignored: it would otherwise reach here with no user and 401 as
    // "not signed in", which reads like the caller forgot a cookie rather than used the wrong scheme.
    if (event.locals.tokenClient)
      error(401, 'This endpoint is for signed-in moderators, not services.');
    if (!event.locals.user) error(401, 'Not signed in.');
    requireAccess(event.locals.user, def.page);
    // A browser session acts here, so a write must be provably same-site. SvelteKit's origin check
    // covers form posts only; a JSON body from another origin needs a preflight this app never answers.
    const { method, headers } = event.request;
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      (headers.get('origin') !== event.url.origin ||
        !headers.get('content-type')?.startsWith('application/json'))
    )
      error(403, `Send JSON from ${event.url.origin}.`);
  });
}

// Render a spec as the shape /xguard/docs already displays. Params come from the schema via zod's
// JSON-Schema projection, so the documented contract is the enforced one — the drift the docs page's
// generated endpoint list was built to avoid, closed for params too.
export function specToDoc(spec: EndpointSpec): EndpointDoc {
  if (!spec.input) return { summary: spec.summary, returns: spec.returns, notes: spec.notes };

  const schema = z.toJSONSchema(spec.input, { io: 'input' }) as {
    properties?: Record<string, { type?: string; description?: string; default?: unknown }>;
    required?: string[];
  };
  const required = new Set(schema.required ?? []);

  return {
    summary: spec.summary,
    params: Object.entries(schema.properties ?? {}).map(([name, p]) => ({
      name,
      type: p.type ?? 'unknown',
      required: required.has(name),
      description:
        p.default !== undefined
          ? `${p.description ?? ''} Defaults to ${JSON.stringify(p.default)}.`.trim()
          : p.description ?? '',
    })),
    returns: spec.returns,
    notes: spec.notes,
  };
}

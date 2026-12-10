import { env } from '~/env/server';
import { isConfiguredSecret } from '~/server/utils/configured-secret';
import { timingSafeEqualStrings } from '~/server/utils/timing-safe-equal';

/**
 * Which configured webhook token a presented value is. `previous` is `WEBHOOK_TOKEN_PREVIOUS`,
 * accepted alongside `WEBHOOK_TOKEN` so the value can change without every caller switching at the
 * same moment. Unset or blank, it matches nothing.
 */
export type WebhookTokenSlot = 'current' | 'previous';

/**
 * Least-privilege tokens for external integrations. Each scope's token is accepted only by the
 * routes that opt into that scope with `WebhookEndpoint(handler, { scopes: [...] })`, so one of them
 * leaking opens its own routes and nothing else. `WEBHOOK_TOKEN` keeps working on those routes too.
 *
 * The scope is bound to the handler, not read from the request URL, so no spelling of a URL a caller
 * sends can move a token onto another route. `routes` is the declared set, as Next.js page paths:
 * `webhook-token-scopes.test.ts` fails when the routes that opt into a scope differ from it.
 *
 * A scoped token is read from `x-webhook-token` or `Authorization: Bearer`, never from `?token=`.
 * Unset or blank, it matches nothing. A value equal (trimmed) to `WEBHOOK_TOKEN`,
 * `WEBHOOK_TOKEN_PREVIOUS`, `PROBE_TOKEN`, `JOB_TOKEN` or another scope's token also matches nothing:
 * it would not be least-privilege, so it is ignored rather than accepted under a narrower name.
 */
export const WEBHOOK_TOKEN_SCOPES = {
  // The chat integration resolves a signed-in user from an integration token.
  'user-lookup': {
    env: 'WEBHOOK_TOKEN_SCOPE_USER_LOOKUP',
    routes: ['/api/auth/user-from-token'],
  },
  // The support desk automations: membership cancellation, cache reset and the desk contact sync.
  'support-desk': {
    env: 'WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK',
    routes: [
      '/api/admin/cancel-subscription',
      '/api/admin/update-freshdesk-customer',
      '/api/mod/reset-user-subscription-caches',
    ],
  },
} as const satisfies Record<string, { env: keyof typeof env; routes: readonly string[] }>;

export type WebhookTokenScope = keyof typeof WEBHOOK_TOKEN_SCOPES;
export type ScopedTokenSlot = `scoped:${WebhookTokenScope}`;

const SCOPES = Object.keys(WEBHOOK_TOKEN_SCOPES) as WebhookTokenScope[];

/**
 * A matched slot as counted: a webhook token, `PROBE_TOKEN` on the health and metrics routes, or a
 * scoped token on a route that accepts its scope.
 */
export type TokenMatchSlot = WebhookTokenSlot | 'probe' | ScopedTokenSlot;

export function matchWebhookToken(presented: unknown): WebhookTokenSlot | undefined {
  if (typeof presented !== 'string') return undefined;
  const current = env.WEBHOOK_TOKEN;
  if (isConfiguredSecret(current) && timingSafeEqualStrings(current, presented)) return 'current';
  const previous = env.WEBHOOK_TOKEN_PREVIOUS;
  if (isConfiguredSecret(previous) && timingSafeEqualStrings(previous, presented))
    return 'previous';
  return undefined;
}

/** `PROBE_TOKEN`, which only the health and metrics routes accept. Unset or blank, it matches nothing. */
export function matchProbeToken(presented: unknown): 'probe' | undefined {
  if (typeof presented !== 'string') return undefined;
  const probe = env.PROBE_TOKEN;
  return isConfiguredSecret(probe) && timingSafeEqualStrings(probe, presented)
    ? 'probe'
    : undefined;
}

/** The scope's token, or undefined while it is unset, blank, or equal to a broader or sibling token. */
function scopedTokenValue(scope: WebhookTokenScope): string | undefined {
  const value = env[WEBHOOK_TOKEN_SCOPES[scope].env];
  if (!isConfiguredSecret(value)) return undefined;
  const trimmed = value.trim();
  const others = [
    env.WEBHOOK_TOKEN,
    env.WEBHOOK_TOKEN_PREVIOUS,
    env.PROBE_TOKEN,
    env.JOB_TOKEN,
    ...SCOPES.filter((other) => other !== scope).map(
      (other) => env[WEBHOOK_TOKEN_SCOPES[other].env]
    ),
  ];
  return others.some((other) => isConfiguredSecret(other) && other.trim() === trimmed)
    ? undefined
    : value;
}

/** The first of `scopes` whose token `presented` is, compared in constant time. */
export function matchScopedWebhookToken(
  presented: unknown,
  scopes: readonly WebhookTokenScope[]
): ScopedTokenSlot | undefined {
  if (typeof presented !== 'string') return undefined;
  for (const scope of scopes) {
    const value = scopedTokenValue(scope);
    if (value !== undefined && timingSafeEqualStrings(value, presented)) return `scoped:${scope}`;
  }
  return undefined;
}

/** Every configured scoped token value, ignored ones included, for redaction and distinctness. */
export function scopedWebhookTokenValues(): string[] {
  return SCOPES.map((scope) => env[WEBHOOK_TOKEN_SCOPES[scope].env]).filter(isConfiguredSecret);
}

/** Every configured webhook token value, for code that must refuse to treat one as something else. */
export function webhookTokenValues(): string[] {
  return [env.WEBHOOK_TOKEN, env.WEBHOOK_TOKEN_PREVIOUS].filter(isConfiguredSecret);
}

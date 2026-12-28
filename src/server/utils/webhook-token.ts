import { loadAuthEnv } from '@civitai/auth';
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
 * Least-privilege tokens for integrations and narrow internal callers. Each scope's token is
 * accepted only by the routes that opt into that scope with
 * `WebhookEndpoint(handler, { scopes: [...] })`, so one of them leaking opens its own routes and
 * nothing else. `WEBHOOK_TOKEN` keeps working on those routes too.
 *
 * The scope is bound to the handler, not read from the request URL, so no spelling of a URL a caller
 * sends can move a token onto another route. `routes` is the declared set, as Next.js page paths:
 * `webhook-token-scopes.test.ts` fails when the routes that opt into a scope differ from it.
 *
 * A scoped token is read from `x-webhook-token` or `Authorization: Bearer`, never from `?token=`.
 * Unset or blank, it matches nothing. A value equal (trimmed) to an unscoped shared token
 * (`WEBHOOK_TOKEN`, `WEBHOOK_TOKEN_PREVIOUS`, `PROBE_TOKEN`, `JOB_TOKEN`, `AUTH_INTERNAL_TOKEN`) or
 * another scope's token also matches nothing: it would not be least-privilege, so it is ignored
 * rather than accepted under a narrower name, and one warning naming the env var (never the value)
 * is logged per ignored value per process.
 */
export const WEBHOOK_TOKEN_SCOPES = {
  // The chat integration resolves a signed-in user from an integration token.
  'user-lookup': {
    env: 'WEBHOOK_TOKEN_SCOPE_USER_LOOKUP',
    routes: ['/api/auth/user-from-token'],
  },
  // The helpdesk automations, which post ticket events to the support webhook.
  'support-desk': {
    env: 'WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK',
    routes: ['/api/webhooks/freshdesk'],
  },
  // Internal callers that only send moderation notices, so they need not hold WEBHOOK_TOKEN.
  'mod-notification': {
    env: 'WEBHOOK_TOKEN_SCOPE_MOD_NOTIFICATION',
    routes: ['/api/mod/send-mod-notification'],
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
    ...unscopedServiceTokenValues(),
    ...SCOPES.filter((other) => other !== scope).map(
      (other) => env[WEBHOOK_TOKEN_SCOPES[other].env]
    ),
  ];
  if (!others.some((other) => isConfiguredSecret(other) && other.trim() === trimmed)) return value;
  warnIgnoredScopedToken(scope, trimmed);
  return undefined;
}

// Keyed by scope and value: each ignored value is reported once per process, and a different
// ignored value again. Reported on the first request that checks the scope, not at startup.
const ignoredScopedTokensWarned = new Set<string>();

function warnIgnoredScopedToken(scope: WebhookTokenScope, value: string) {
  const key = `${scope}\0${value}`;
  if (ignoredScopedTokensWarned.has(key)) return;
  ignoredScopedTokensWarned.add(key);
  console.warn(
    `[webhook-token] ${WEBHOOK_TOKEN_SCOPES[scope].env} is ignored: it equals another configured token. Set a distinct value.`
  );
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

/** Whether `presented` is exactly one of `serviceBearerTokenValues`, compared in constant time. */
export function isServiceBearerToken(presented: unknown): boolean {
  if (typeof presented !== 'string') return false;
  let matched = false;
  // Every value is compared, so the time taken does not say which one matched.
  for (const value of serviceBearerTokenValues())
    matched = timingSafeEqualStrings(value, presented) || matched;
  return matched;
}

/**
 * Every configured shared token some route accepts as `Authorization: Bearer` or `?token=`: the
 * unscoped ones (`unscopedServiceTokenValues`) and the scoped tokens, ignored ones included.
 */
export function serviceBearerTokenValues(): string[] {
  return [...unscopedServiceTokenValues(), ...scopedWebhookTokenValues()];
}

/**
 * The shared tokens that are not scoped: the webhook tokens, `PROBE_TOKEN`, `JOB_TOKEN`
 * (JobEndpoint) and `AUTH_INTERNAL_TOKEN` (the /api/internal/email-* routes). A scoped token equal to
 * one of them is ignored. Unset or blank values are left out.
 */
function unscopedServiceTokenValues(): string[] {
  return [...webhookTokenValues(), env.PROBE_TOKEN, env.JOB_TOKEN, authInternalToken()].filter(
    isConfiguredSecret
  );
}

/** `AUTH_INTERNAL_TOKEN` as the routes accepting it read it; an auth env that fails to load is unset. */
function authInternalToken(): string | undefined {
  try {
    return loadAuthEnv().AUTH_INTERNAL_TOKEN;
  } catch {
    return undefined;
  }
}

/** Every configured scoped token value, ignored ones included, for redaction and distinctness. */
export function scopedWebhookTokenValues(): string[] {
  return SCOPES.map((scope) => env[WEBHOOK_TOKEN_SCOPES[scope].env]).filter(isConfiguredSecret);
}

/** Every configured webhook token value, for code that must refuse to treat one as something else. */
export function webhookTokenValues(): string[] {
  return [env.WEBHOOK_TOKEN, env.WEBHOOK_TOKEN_PREVIOUS].filter(isConfiguredSecret);
}

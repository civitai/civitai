import { env } from '$env/dynamic/private';
import { TokenScope } from '@civitai/auth/token-scope';
import { db } from '$lib/server/db/db';
import { logToAxiom } from '$lib/server/axiom';
import { CLIENT_ID, getExchangeResources, resourceError } from './exchange-resources';

// The resources a hub session token can be exchanged for (session-exchange.ts), from
// OAUTH_SESSION_EXCHANGE_RESOURCES. A registry of its own, never read by the access-token exchange, so an
// entry here cannot reach that registry's all-or-nothing parser, and a hub that predates this var ignores
// it. Each entry has exactly four keys:
//   resource    — the exact URL the token's `aud` names;
//   scopes      — what the token may carry: names from SESSION_SCOPES only;
//   sessionApps — the confidential clients that may exchange a session for it (non-empty);
//   maxTtl      — the token's lifetime cap in seconds, an integer from 1 to 60.
// Validation is all or nothing for this registry alone: one bad entry and no session resource is
// registered, logged as `oauth-session-exchange-resources-invalid`.

export interface SessionExchangeResource {
  resource: string;
  scopes: bigint;
  sessionApps: string[];
  maxTtl: number;
}

const KEYS = new Set(['resource', 'scopes', 'sessionApps', 'maxTtl']);
/** The scope names a session resource may list. */
const SESSION_SCOPES: ReadonlySet<string> = new Set(['ModerationImageRating']);
export const SESSION_EXCHANGE_MAX_TTL = 60;

function sessionScopesFrom(value: unknown): bigint | string {
  if (!Array.isArray(value) || value.length === 0) return 'scopes must be a non-empty list';
  let bits = 0n;
  for (const name of value) {
    if (typeof name !== 'string' || !SESSION_SCOPES.has(name)) {
      return `scope ${String(name)} is not a session-exchange scope`;
    }
    bits |= TokenScope[name as keyof typeof TokenScope];
  }
  return bits;
}

/** The session registry parsed from `raw`, or the first reason it is invalid. */
export function parseSessionExchangeResources(
  raw: string | undefined
): { resources: SessionExchangeResource[] } | { error: string } {
  if (!raw?.trim()) return { resources: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'OAUTH_SESSION_EXCHANGE_RESOURCES is not valid JSON' };
  }
  if (!Array.isArray(parsed)) {
    return { error: 'OAUTH_SESSION_EXCHANGE_RESOURCES must be a JSON array' };
  }
  const resources: SessionExchangeResource[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { error: 'each entry must be an object' };
    }
    const e = entry as Record<string, unknown>;
    const urlError = resourceError(e.resource);
    if (urlError) return { error: urlError };
    const resource = e.resource as string;
    const extra = Object.keys(e).find((k) => !KEYS.has(k));
    if (extra !== undefined) return { error: `${resource}: ${extra} is not allowed` };
    if (seen.has(resource)) return { error: `resource ${resource} is listed twice` };
    seen.add(resource);

    const scopes = sessionScopesFrom(e.scopes);
    if (typeof scopes === 'string') return { error: `${resource}: ${scopes}` };

    const apps = e.sessionApps;
    if (!Array.isArray(apps) || apps.length === 0) {
      return { error: `${resource}: sessionApps must be a non-empty list` };
    }
    if (apps.some((id) => typeof id !== 'string' || !CLIENT_ID.test(id))) {
      return { error: `${resource}: sessionApps has an invalid client id` };
    }

    const maxTtl = e.maxTtl;
    if (
      typeof maxTtl !== 'number' ||
      !Number.isInteger(maxTtl) ||
      maxTtl < 1 ||
      maxTtl > SESSION_EXCHANGE_MAX_TTL
    ) {
      return {
        error: `${resource}: maxTtl must be an integer from 1 to ${SESSION_EXCHANGE_MAX_TTL}`,
      };
    }
    resources.push({ resource, scopes, sessionApps: apps as string[], maxTtl });
  }
  return { resources };
}

async function load(raw: string | undefined): Promise<SessionExchangeResource[]> {
  const parsed = parseSessionExchangeResources(raw);
  if ('error' in parsed) {
    void logToAxiom({
      type: 'error',
      name: 'oauth-session-exchange-resources-invalid',
      message: parsed.error,
    });
    return [];
  }
  if (parsed.resources.length === 0) return [];
  // One URL is one kind of resource: a session resource also in the access-token registry would be
  // reachable by both exchanges under different rules.
  const accessResources = new Set((await getExchangeResources()).map((r) => r.resource));
  const shared = parsed.resources.find((r) => accessResources.has(r.resource));
  if (shared) {
    void logToAxiom({
      type: 'error',
      name: 'oauth-session-exchange-resources-invalid',
      message: `resource ${shared.resource} is also in OAUTH_EXCHANGE_RESOURCES`,
    });
    return [];
  }
  // A resource string must never also be a client id: an `aud` names one or the other.
  const collisions = await db
    .selectFrom('OauthClient')
    .select('id')
    .where(
      'id',
      'in',
      parsed.resources.map((r) => r.resource)
    )
    .execute();
  if (collisions.length > 0) {
    void logToAxiom({
      type: 'error',
      name: 'oauth-session-exchange-resources-invalid',
      message: `resource ${collisions[0].id} is also an OAuth client id`,
    });
    return [];
  }
  return parsed.resources;
}

// Keyed on both variables: the overlap check above reads the access-token registry too.
let cache: { raw: string; resources: Promise<SessionExchangeResource[]> } | undefined;

/** The registered session resources, parsed once per distinct env value; a failed lookup is retried. */
export async function getSessionExchangeResources(): Promise<SessionExchangeResource[]> {
  const raw = JSON.stringify([
    env.OAUTH_SESSION_EXCHANGE_RESOURCES ?? null,
    env.OAUTH_EXCHANGE_RESOURCES ?? null,
  ]);
  if (cache && cache.raw === raw) return cache.resources;
  const resources = load(env.OAUTH_SESSION_EXCHANGE_RESOURCES);
  cache = { raw, resources };
  resources.catch(() => {
    if (cache?.resources === resources) cache = undefined;
  });
  return resources;
}

/** The session entry registered for exactly `resource`, or undefined. */
export async function findSessionExchangeResource(
  resource: string
): Promise<SessionExchangeResource | undefined> {
  return (await getSessionExchangeResources()).find((r) => r.resource === resource);
}

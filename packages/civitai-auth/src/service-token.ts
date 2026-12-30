import * as z from 'zod';
import { hubFetch } from './hub';

export interface MintServiceTokenInput {
  clientId: string;
  clientSecret: string;
  /** The API the token is for; the hub makes it the token's audience. */
  resource: string;
  signal?: AbortSignal;
}

/** The HTTP Basic credentials a confidential client authenticates with at the hub (RFC 6749 §2.3.1). */
export function clientBasicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(
    `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
  ).toString('base64')}`;
}

export class ServiceTokenError extends Error {
  constructor(public readonly status: number) {
    super(`hub service token refused: ${status}`);
    this.name = 'ServiceTokenError';
  }
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

/**
 * A service client's own token for one resource (`client_credentials` with `resource`). Callers cache
 * it; in the main app that is `hubServiceToken`. See docs/auth/service-clients.md.
 */
export async function mintServiceToken({
  clientId,
  clientSecret,
  resource,
  signal,
}: MintServiceTokenInput): Promise<{ accessToken: string; expiresIn: number }> {
  const res = await hubFetch('/api/auth/oauth/token', {
    signal,
    method: 'POST',
    headers: {
      authorization: clientBasicAuth(clientId, clientSecret),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', resource }),
  });
  if (!res.ok) throw new ServiceTokenError(res.status);
  const body = tokenResponseSchema.parse(await res.json());
  return { accessToken: body.access_token, expiresIn: body.expires_in };
}

export interface ServiceTokenSourceInput extends Omit<MintServiceTokenInput, 'signal'> {
  /** Per mint. Always set, so a mint never runs on hubFetch's much shorter default. */
  timeoutMs?: number;
}

export interface ServiceTokenSourceDeps {
  mint?: typeof mintServiceToken;
  now?: () => number;
  /** Hears the first failed background refresh of each failure streak. */
  onRefreshError?: (error: unknown) => void;
}

// After the resource rejects a token, at most one replacement is minted per window: a burst of
// rejections would otherwise spend the hub's per-client mint limit and get good mints refused.
const FORCED_MINT_FLOOR_MS = 30_000;
const DEFAULT_MINT_TIMEOUT_MS = 8_000;
// After a failed mint (a refusal or a timeout), no mint is tried for this long, doubling per failure up
// to the cap: during a hub outage, mint traffic would otherwise follow the request rate.
const MINT_BACKOFF_MS = 5_000;
const MINT_BACKOFF_MAX_MS = 60_000;

/**
 * A service client's token for one resource, cached in this process. A token is served as is for the
 * first third of its lifetime, refreshed in the background during the second, and never served past
 * two thirds. Concurrent callers share one mint. Call `invalidate()` when the resource answers 401;
 * the next `token()` mints a replacement. For a cache shared across pods, see the main app's
 * `hubServiceToken`.
 */
export function createServiceTokenSource(
  {
    clientId,
    clientSecret,
    resource,
    timeoutMs = DEFAULT_MINT_TIMEOUT_MS,
  }: ServiceTokenSourceInput,
  {
    mint = mintServiceToken,
    now = Date.now,
    onRefreshError = (error) => console.warn('[service-token] background refresh failed', error),
  }: ServiceTokenSourceDeps = {}
) {
  let current: { token: string; mintedAt: number; lifetimeMs: number } | null = null;
  let inflight: Promise<string> | null = null;
  let rejected = false;
  let lastForcedMintAt = -Infinity;
  let failure: { error: unknown; until: number; delayMs: number } | null = null;
  let refreshErrorReported = false;

  const servable = (at: number) =>
    current !== null && at - current.mintedAt < (current.lifetimeMs * 2) / 3;

  const startMint = (): Promise<string> => {
    if (inflight) return inflight;
    if (failure && now() < failure.until) return Promise.reject(failure.error);
    const minting = (async () => {
      const startedAt = now();
      try {
        const { accessToken, expiresIn } = await mint({
          clientId,
          clientSecret,
          resource,
          signal: AbortSignal.timeout(timeoutMs),
        });
        current = { token: accessToken, mintedAt: startedAt, lifetimeMs: expiresIn * 1000 };
        rejected = false;
        failure = null;
        refreshErrorReported = false;
        return accessToken;
      } catch (error) {
        const delayMs = failure
          ? Math.min(failure.delayMs * 2, MINT_BACKOFF_MAX_MS)
          : MINT_BACKOFF_MS;
        failure = { error, until: now() + delayMs, delayMs };
        throw error;
      }
    })();
    inflight = minting;
    const clear = () => {
      if (inflight === minting) inflight = null;
    };
    minting.then(clear, clear);
    return minting;
  };

  return {
    async token(): Promise<string> {
      const at = now();
      if (current && rejected) {
        if (at - lastForcedMintAt < FORCED_MINT_FLOOR_MS) {
          if (inflight) return inflight;
          if (servable(at)) return current.token;
        } else if (!inflight && !(failure && at < failure.until)) {
          // Only a mint that actually starts spends the window, not one the backoff refuses.
          lastForcedMintAt = at;
        }
        return startMint();
      }
      if (current && at - current.mintedAt < current.lifetimeMs / 3) return current.token;
      if (current && servable(at)) {
        // A failed background refresh leaves the current token in use; a later call retries once the
        // mint backoff has passed.
        startMint().catch((error: unknown) => {
          if (refreshErrorReported) return;
          refreshErrorReported = true;
          onRefreshError(error);
        });
        return current.token;
      }
      return startMint();
    },
    /**
     * The resource rejected the token: the next `token()` mints a replacement. Passing the rejected
     * token makes a late rejection of one already replaced a no-op.
     */
    invalidate(token?: string): void {
      if (token !== undefined && current?.token !== token) return;
      rejected = true;
    },
  };
}

export type ServiceTokenSource = ReturnType<typeof createServiceTokenSource>;

/** No token could be had, so the request was never sent. */
export class ServiceTokenUnavailableError extends Error {
  constructor(cause: unknown) {
    super('service token unavailable', { cause });
    this.name = 'ServiceTokenUnavailableError';
  }
}

export interface ServiceCredential {
  token(): Promise<string>;
  /** `rejected` is the token the resource refused; a source may use it to ignore a rejection of a token it has already replaced. */
  invalidate(rejected?: string): void | Promise<void>;
}

/**
 * Sends with the credential's token and, when the resource answers 401, once more with a replacement.
 * A 401 is refused before the resource acts, so even a write is safe to send twice: `send` builds a
 * fresh request (body, deadline) per call. A token that cannot be had throws
 * `ServiceTokenUnavailableError`.
 */
export async function sendWithServiceToken(
  credential: ServiceCredential,
  send: (token: string) => Promise<Response>
): Promise<Response> {
  const token = () =>
    credential.token().catch((error: unknown) => {
      throw new ServiceTokenUnavailableError(error);
    });
  const first = await token();
  const res = await send(first);
  if (res.status !== 401) return res;
  try {
    await credential.invalidate(first);
  } catch {
    return res;
  }
  // A source that will not replace the token yet (its mint floor) hands the same one back.
  const fresh = await token();
  if (fresh === first) return res;
  // An unread body holds its connection until garbage collection.
  await res.body?.cancel().catch(() => {});
  const retried = await send(fresh);
  if (retried.status === 401) await Promise.resolve(credential.invalidate(fresh)).catch(() => {});
  return retried;
}

/**
 * A drop-in `fetch` that sends `credential()`'s token as the bearer and invalidates it when the
 * resource answers 401. A failed mint rejects, as a transport failure does; with no credential the
 * request goes out as it came.
 */
export function serviceTokenFetch(
  credential: () => Pick<ServiceTokenSource, 'token' | 'invalidate'> | null
): typeof fetch {
  return async (input, init) => {
    const source = credential();
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    const token = source ? await source.token() : undefined;
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const res = await fetch(input, { ...init, headers });
    if (res.status === 401) source?.invalidate(token);
    return res;
  };
}

export const ORCHESTRATION_RESOURCE = 'https://orchestration.civitai.com';
/** The same prod orchestrator, reached from inside the cluster. */
const ORCHESTRATION_IN_CLUSTER_ORIGIN =
  'http://orchestration-api.orchestration-poc.svc.cluster.local:8080';

const originOf = (url: string | undefined) => {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
};

/** Whether `endpoint` is the prod orchestrator, at its public or its in-cluster address. */
export function isProdOrchestratorEndpoint(endpoint: string | undefined): boolean {
  const origin = originOf(endpoint);
  return (
    origin === new URL(ORCHESTRATION_RESOURCE).origin || origin === ORCHESTRATION_IN_CLUSTER_ORIGIN
  );
}

export type ServiceClient = { clientId: string; clientSecret: string };

type ServiceClientEnv = {
  SERVICE_CLIENT_ID?: string;
  SERVICE_CLIENT_SECRET?: string;
  ORCHESTRATOR_CLIENT_ID?: string;
  ORCHESTRATOR_CLIENT_SECRET?: string;
  ORCHESTRATOR_RESOURCE?: string;
  BUZZ_CLIENT_ID?: string;
  BUZZ_CLIENT_SECRET?: string;
};

const clientPair = (id: string | undefined, secret: string | undefined): ServiceClient | null =>
  id && secret ? { clientId: id, clientSecret: secret } : null;

const legacyClient = (env: ServiceClientEnv, legacy: 'ORCHESTRATOR' | 'BUZZ') =>
  clientPair(env[`${legacy}_CLIENT_ID`], env[`${legacy}_CLIENT_SECRET`]);

/**
 * The app's one hub service client: `SERVICE_CLIENT_ID` and `SERVICE_CLIENT_SECRET`, else the pair
 * named for a single service (`<legacy>_CLIENT_ID` and `_SECRET`). Which services it is used for is
 * each service's own setting, its `<SERVICE>_RESOURCE`.
 */
export const serviceClientFromEnv = (env: ServiceClientEnv, legacy: 'ORCHESTRATOR' | 'BUZZ') =>
  clientPair(env.SERVICE_CLIENT_ID, env.SERVICE_CLIENT_SECRET) ?? legacyClient(env, legacy);

/**
 * The client and resource for orchestrator calls, or null. `ORCHESTRATOR_RESOURCE` switches the
 * app's service client on for the orchestrator; `ORCHESTRATOR_CLIENT_ID` and `_SECRET` alone still do,
 * for the prod resource.
 */
export function orchestratorServiceClient(
  env: ServiceClientEnv
): (ServiceClient & { resource: string }) | null {
  const resource = env.ORCHESTRATOR_RESOURCE;
  const client = resource
    ? serviceClientFromEnv(env, 'ORCHESTRATOR')
    : legacyClient(env, 'ORCHESTRATOR');
  return client && { ...client, resource: resource ?? ORCHESTRATION_RESOURCE };
}

export type SystemOrchestratorEnv = ServiceClientEnv & {
  ORCHESTRATOR_ACCESS_TOKEN?: string;
  ORCHESTRATOR_MODE?: string;
  // So a whole env object (`process.env`, `$env/dynamic/private`) can be passed.
  [key: string]: string | undefined;
};

export type OrchestratorCredential = Pick<ServiceTokenSource, 'token' | 'invalidate'> & {
  kind: 'service' | 'classic';
};

const sources = new Map<string, ServiceTokenSource>();

function sharedSource(input: ServiceTokenSourceInput): ServiceTokenSource {
  const key = `${input.clientId}\n${input.clientSecret}\n${input.resource}`;
  let source = sources.get(key);
  if (!source) {
    source = createServiceTokenSource(input);
    sources.set(key, source);
  }
  return source;
}

export type OrchestratorMisconfiguration = {
  endpointOrigin: string | null;
  resourceOrigin: string;
};

const reportedMisconfigurations = new Set<string>();

/**
 * An app's own orchestrator credential: a hub service token when `orchestratorServiceClient` finds a
 * client, and only that; else the classical `ORCHESTRATOR_ACCESS_TOKEN`; else null.
 * `ORCHESTRATOR_MODE=dev` stays classical. With the client set but `ORCHESTRATOR_ENDPOINT` not the
 * resource it mints for (or, for the prod resource, its in-cluster address), it is null, and
 * `onMisconfigured` hears of it once. The main app's counterpart, `getSystemOrchestratorToken`, has
 * neither the dev nor the origin rule, deliberately.
 */
export function systemOrchestratorCredential(
  env: SystemOrchestratorEnv,
  { onMisconfigured }: { onMisconfigured?: (detail: OrchestratorMisconfiguration) => void } = {}
): OrchestratorCredential | null {
  const client = orchestratorServiceClient(env);
  if (client && env.ORCHESTRATOR_MODE !== 'dev') {
    const { clientId, clientSecret, resource } = client;
    const endpointOrigin = originOf(env.ORCHESTRATOR_ENDPOINT);
    const resourceOrigin = originOf(resource) ?? resource;
    // Never send the token to a host other than its audience, and never fall back to the classical
    // key when the client is configured.
    const served =
      resource === ORCHESTRATION_RESOURCE
        ? isProdOrchestratorEndpoint(env.ORCHESTRATOR_ENDPOINT)
        : endpointOrigin !== null && endpointOrigin === resourceOrigin;
    if (!served) {
      const reportKey = `${clientId}\n${endpointOrigin}`;
      if (!reportedMisconfigurations.has(reportKey)) {
        reportedMisconfigurations.add(reportKey);
        onMisconfigured?.({ endpointOrigin, resourceOrigin });
      }
      return null;
    }
    const source = sharedSource({ clientId, clientSecret, resource });
    return { kind: 'service', token: source.token, invalidate: source.invalidate };
  }
  const classic = env.ORCHESTRATOR_ACCESS_TOKEN;
  if (!classic) return null;
  return { kind: 'classic', token: async () => classic, invalidate: () => undefined };
}

export type SignalsEnv = ServiceClientEnv & {
  SIGNALS_RESOURCE?: string;
  [key: string]: string | undefined;
};

/**
 * An app's token for the signals API, or null: `SIGNALS_RESOURCE` switches the app's service client
 * on for it.
 */
export function signalsCredential(env: SignalsEnv): ServiceTokenSource | null {
  const resource = env.SIGNALS_RESOURCE;
  const client = resource
    ? serviceClientFromEnv(env, 'BUZZ') ?? legacyClient(env, 'ORCHESTRATOR')
    : null;
  return client && resource ? sharedSource({ ...client, resource }) : null;
}

/** `fetch` for an app's own requests to the signals API: sends its token when it has one. */
export const signalsFetch = (env: SignalsEnv) => serviceTokenFetch(() => signalsCredential(env));

/**
 * The url to hand another service to publish one user's signal on, such as a workflow callback:
 * `url` signed by signals for that user and signal type. The plain `url` when the app has no signals
 * token or signing fails; signals honours that only until it requires credentials.
 */
export async function signedSignalUrl(env: SignalsEnv, url: string): Promise<string> {
  if (!signalsCredential(env)) return url;
  try {
    const res = await signalsFetch(env)(`${url}/signedUrl`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return url;
    const { url: signed } = (await res.json()) as { url?: string };
    return signed ?? url;
  } catch {
    return url;
  }
}

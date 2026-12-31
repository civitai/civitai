# Service Clients: Server-to-Server Tokens From the Auth Hub

A **service client** is how one of our servers calls another of our servers as itself, with no user
involved. It asks the auth hub for a 15-minute access token for one **resource** (the API it calls), and
sends that token as a bearer.

Use a service client when a server needs its own identity at another service. Don't share a static key
between services, and don't borrow a user's token for work the server does on its own behalf.

## Registering one (hub admins)

1. Create the client on the hub admin's `/admin/access` page as a service client. It is confidential and
   holds exactly one grant, `urn:civitai:grant:service`.
2. Add it to the `services` of the resource it calls in the hub's `OAUTH_EXCHANGE_RESOURCES`, with the
   scopes it needs and a uid. The format is in `apps/auth/.env.example`. A client calling two resources
   needs an entry in each, with a different uid: reusing one empties the later resource's services.
3. Record the uid in [`apps/auth/docs/service-uids.md`](../../apps/auth/docs/service-uids.md) in the same
   change.

## Configuring an app

An app has one registration, so one id and secret: `SERVICE_CLIENT_ID` and `SERVICE_CLIENT_SECRET`
(`serviceClientFromEnv` in `@civitai/auth/service-token`). Each service it calls is switched on by that
service's resource at the hub: `ORCHESTRATOR_RESOURCE`, `BUZZ_RESOURCE`, `SIGNALS_RESOURCE`. Set a resource
only once the client is listed on it at the hub. The id and secret were first named per service
(`ORCHESTRATOR_CLIENT_ID`, `BUZZ_CLIENT_ID` and their secrets); those names still work, and the orchestrator
pair needs no `ORCHESTRATOR_RESOURCE`.

## Getting a token

The request is `client_credentials` with exactly one `resource`, authenticated with the client's id and
secret (HTTP Basic), at the hub's `/api/auth/oauth/token`. A server calling two resources asks for one
token per resource.

**In the main app, always use `hubServiceToken`** (`src/server/auth/hub-service-token.ts`); never write
your own request or cache:

```ts
const source = hubServiceToken('https://example.civitai.com', { clientId, clientSecret });

const token = await source.token();
const res = await source.call((token) => fetch(url, { headers: { Authorization: `Bearer ${token}` } }));
```

The site's own orchestrator credential is one such caller: `getSystemOrchestratorToken`
(`src/server/services/orchestrator/system-token.ts`) sends a hub token for `ORCHESTRATOR_RESOURCE` when it
and the service client are set, and the static `ORCHESTRATOR_ACCESS_TOKEN` otherwise. Make those calls with `internalOrchestratorClient` (the wrappers take it as `client`), or
`systemOrchestratorFetch` for a raw request; both invalidate the token on a 401.

The signals API is another: `signalsFetch` (`src/server/signals/signals-fetch.ts`) sends a hub token for
`SIGNALS_RESOURCE` when the resource and the service client are set, and no token otherwise.
Make every request to `SIGNALS_ENDPOINT` with it. A url handed to another service to call back on, such as a
workflow callback, is one signals signed for that user and signal type (`orchestrator.utils.ts`).
Another app makes its signals requests with `signalsFetch(env)` and gets that url from `signedSignalUrl`, both
in `@civitai/auth/service-token`.

The token is cached in redis and shared by every pod: refreshed once it is 5 minutes old and never handed
out past 10, a budget that assumes the hub's 15-minute lifetime. Only a minted token is cached; a failed
mint caches nothing. When the resource answers 401, call `invalidate()` and the next `token()` mints a
fresh one; `call` re-mints and resends itself, so prefer it wherever the request is yours to send. A hub refusal throws `ServiceTokenError` with the HTTP `status`.

Another TypeScript app uses `createServiceTokenSource` from `@civitai/auth`: the same refresh rules, cached
in the process instead of redis, with `invalidate()` for a 401 (at most one replacement mint per 30 s). Both
helpers wrap `mintServiceToken`. For an app's own orchestrator calls, `systemOrchestratorCredential(env)`
picks the hub token or the classical key from the same env vars as the main app (classical in
`ORCHESTRATOR_MODE=dev`); `serviceTokenFetch` sends with it (apps/moderator). apps/auth also uses the
credential.
Go can't import either: `apps/app-index-go/internal/token` is
its token source, and `apps/app-data-go/internal/token` started as a copy of it.

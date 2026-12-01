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

Tokens are cached in redis and shared by every pod (while the cache is unreachable, each pod mints its
own). A cached token is refreshed once it is 5 minutes old and is never handed out past 10, so it always
has time left; that budget assumes the hub's 15-minute lifetime. `call` re-mints once and resends when the
resource answers 401, so prefer it wherever the request is yours to send; use `token` only where a client
library sets the header. A hub refusal throws `ServiceTokenError` with the HTTP `status`.

Another TypeScript app mints with `mintServiceToken` from `@civitai/auth`, which the helper wraps, and
stops using a token well before it expires. Go can't import either: `apps/app-index-go/internal/token` is
its token source, and `apps/app-data-go/internal/token` started as a copy of it.

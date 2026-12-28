# Auth: hub ↔ apps — architecture overview

A standalone description of how authentication is *supposed* to work across the monorepo. This is the spec — use
it to check whether the implementation matches the intent. It does not describe the (in-progress) cutover steps,
only the target architecture.

## 1. Roles

- **Hub** — `apps/auth` (SvelteKit, `auth.civitai.com`). The **sole producer and issuer** of sessions. It runs
  login (OAuth/email), mints session tokens, holds the signing key, and publishes its public key (JWKS).
- **Spokes** — every other app: the main app (`civitai.com`, Next.js), `civitai.red` (same Next codebase, a
  different registrable domain), and the moderator app. Spokes are **consumers**: they verify and read sessions,
  but never mint them.
- **`@civitai/auth` package** — the **only** interface between any app and the hub. All hub interaction goes
  through it (see §6). Apps never hand-roll a request to the hub.

## 2. The session token (`civ-token`)

- A **thin** ES256-signed JWS. Claims are **identity-only**: `sub` (userId), `jti` (session/token id),
  `signedAt`, plus standard `iss`/`iat`/`exp`. It does **not** embed the rich user.
- Stored as an httpOnly cookie on `.civitai.com`: `__Secure-civ-token` in prod (https), `civ-token` in dev
  (http). The cookie name + secure flag are derived in one place in the package (`sessionCookieName()`,
  `isSecureCookie()`) so the hub and every spoke agree.
- The **rich user** is resolved per-request from a **shared Redis cache** (`session:data2:{userId}`) that the hub
  populates. Spokes read the cache; on a miss they fetch the hub's identity endpoint. One producer, many readers.

## 3. Verification (spokes)

- Spokes verify the `civ-token` **locally** with the hub's **public key** (ES256/JWKS) — no per-request hop to
  the hub to validate a token.
- The **private key never leaves the hub**. No shared symmetric secret is needed for verification.
- Resolving the user after a valid token: **shared cache → hub identity endpoint on a miss**.

## 4. Core flows

- **Login** — happens at the hub. A spoke redirects to the hub's `/login` (with a `returnUrl`); the hub
  authenticates, mints a `civ-token`, sets the cookie, and redirects back. **One exception:** when the login
  is an account *switch* (a different user's session is already on the hub cookie) and the `returnUrl` is a
  first-party spoke's `/api/auth/authorize` on a **different registrable domain**, the hub does **not** set
  its own cookie — that cookie is civitai.com's session too, and re-pointing it is the cross-domain switch
  bug. The identity travels instead as a single-use, path-scoped `civ-pending` record consumed once at
  `/api/auth/oauth/authorize`. See §7. An account picked for a first-party app on the hub's `/choose` page
  travels the same way, as a single-use `civ-pick` record (§5).
- **Logout** — the spoke clears its cookies and asks the hub to **revoke** the token (best-effort; a hub blip
  must never block logout).
- **Rolling refresh** — the thin token is a fixed window from issue. When it ages past the update age (~24h of
  activity), the spoke asks the hub to **re-mint** the same session (same user, fresh window) and re-sets the
  cookie. Only the hub can mint.

## 5. Multi-account + impersonation

- **Device-level account switching.** The hub keeps a **per-browser device set**: an httpOnly `civ-device`
  cookie maps to a Redis set `device:accounts:{deviceId}` of `userId → lastSwitchedAt`, **30-day rolling**.
  - A switch is authorized by **an active session AND the target being in this device's set and fresh (<30d)**.
    No client-held credential, and no DB-level User↔User link (so no cross-device association).
  - The browser keeps a **durable, credential-free roster** (localStorage: `{id, username, avatar}`) purely so
    the user always sees which accounts they've used here. Switchability is the device set; an account that
    ages out of the 30-day window stays listed but requires a fresh login when clicked.
- **Account chooser (`/choose`).** With flag `hub-account-chooser` on, `/api/auth/oauth/authorize` sends
  `prompt=select_account` from a first-party app with no consent screen to `/choose` (flag off: to the
  add-account sign-in, `/login?reason=switch-accounts`, which returns to `/authorize`). A registered app picks
  on its consent page, whose picker switches the hub session as the account switcher does. A pick on `/choose`
  offers the accounts the switcher offers, is single-use, applies to one first-party client, and leaves the hub
  session as it was; picking the session's own account records nothing. While viewing as another user,
  `/choose` offers an app no accounts, only a link to the switch page, which ends view-as and returns to
  `/authorize`; picks are refused during view-as. An `account` value on authorize is only compared with the
  account the code would be for. On a mismatch, `prompt=none` gets `login_required`, an approval goes back to
  the consent page, and otherwise a first-party app's user goes to `/choose` and a registered app's user to its
  consent page; with the flag off, the app gets `account_selection_required`. "Use another account" on
  `/choose` re-points the hub's active account, by design.
- **Moderator impersonation.** The **only** authorization is that the requester's own session is a **moderator**
  (no internal token, no extra credential). The hub mints a `civ-token` for the target carrying an
  `impersonatedBy: <moderatorId>` claim; "exit" reads that claim and re-mints the moderator's session.
  Impersonation does **not** touch the device account set. Exit, account switch and logout each end any App Block credentials the impersonation minted. The audit (`ModActivity`) is written by the app.

## 6. The package boundary (critical invariant)

**No app ever hand-rolls a request to the hub.** Every hub interaction goes through `@civitai/auth`:

- **Server → hub** clients: `createSessionClient` (token→user, invalidate/refresh), `createDeviceAccountClient`
  (account-set list/switch/remove), `createSessionTokenClient` (rolling refresh + revoke),
  `createImpersonationClient` (impersonate/exit), `createSessionSigner` (hub-only minting), `createAuthVerifier`.
- **Browser → same-origin proxy** client: `@civitai/auth/client` (`authClient`) — `listAccounts` / `switchAccount`
  / `removeAccount` / `impersonate` / `exitImpersonation`. Browser-safe (no server deps).
- **App API routes** that touch the hub are **thin proxies** over the server clients: they forward the browser's
  cookies and add only framework glue (e.g. setting the response cookie). No hub URLs or request shapes inline.
- **Client components** never `fetch` an auth endpoint directly — they go through the app's account context
  (`AccountProvider`), which calls `authClient`.

Why: a single producer + single contract means a hub route or session-shape change touches one package, not
dozens of call sites.

## 7. Cross-domain (`civitai.red`, and `localhost` against prod)

A different registrable domain can't see the `.civitai.com` cookie. So the hub issues a short-lived
**authorization code** (the OAuth auth-code + PKCE first-party bridge), redirects to the spoke with it, and the
spoke **redeems** it server-side at the hub (`POST /api/auth/oauth/session`) for its own `civ-token` (stored in
its own cookie). `localhost` developing against the prod hub is just another such cross-domain spoke. Cookie
secure-ness must follow the **spoke's own** serving protocol (http localhost ⇒ non-secure cookie), not the
issuer's. *(Same mechanism for `.red` and localhost.)*

**The hub cookie is civitai.com's session cookie.** It is not a separate hub-only slot: the hub sets
`Domain=.civitai.com` (`apps/auth/src/lib/server/auth/cookie.ts`) and the main app sets the same name over
`Domain=civitai.com` (`src/server/auth/civ-cookie.ts`) — RFC 6265 treats those as one slot. So a login
performed *in order to reach `civitai.red`* used to silently re-point civitai.com to the new account, while
switching back on `.red` used the device switch, which never touches the hub cookie — leaving `.com` on the
wrong account. The `civ-pending` hand-off exists to break that coupling. An account pick for one app is carried
the same way in its own `civ-pick` record, so picking never re-points the hub cookie.

## 8. Security invariants (must always hold)

- The signing **private key lives only on the hub**; spokes are verify-only.
- The `civ-token` is **identity-only** — no authorization/role data is trusted from the token body beyond
  identity; roles come from the resolved user.
- **No client-held long-lived credential** grants account access (the old localStorage AES token is gone);
  switching is gated server-side by the device set, impersonation by moderator status.
- Service-to-service hub calls (cache bust/refresh by userId) use a dedicated `AUTH_INTERNAL_TOKEN`, never a
  user session token.
- Secrets are never committed; `.env` is gitignored.

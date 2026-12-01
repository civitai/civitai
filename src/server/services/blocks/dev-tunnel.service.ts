import { env } from '~/env/server';
import { delIfValue } from '~/server/redis/atomic';
import {
  REDIS_KEYS,
  REDIS_SYS_KEYS,
  redis,
  sysRedis,
  withSysReadDeadline,
} from '~/server/redis/client';
import { boundedClusterCall } from '~/server/utils/cluster-window-count';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { newBlockInstanceId } from '~/server/utils/app-block-ids';
import {
  getDp1Target,
  k8sFetch,
  unwrap,
  waitForApplyJob,
} from '~/server/services/blocks/apps-pipeline.service';
import {
  DEV_TUNNEL_SESSION_BUZZ_CAP,
  fingerprintSshPublicKey,
  generateDevHostLabel,
  isValidSessionHost,
  normalizeSshPublicKey,
  sessionHostDomains,
  sessionHostKind,
} from '~/server/services/blocks/dev-tunnel-session';
import {
  drainPreviewRevokeQueue,
  PREVIEW_REVOKE_SESSION_MAX_AGE_MS,
  revokePreviewSession,
} from '~/server/services/blocks/preview-revoke.service';
import { previewHostHash } from '~/server/services/blocks/preview-session-host';
import {
  recordDevTunnelDnsGc,
  recordDevTunnelMint,
  recordDevTunnelTeardown,
  type DevTunnelDnsGcOutcome,
  type DevTunnelTeardownReason,
} from '~/server/prom/dev-tunnel.metrics';
import {
  clampTunnelDeclaredScopes,
  parseBuzzBudgetPerGen,
} from '~/server/services/blocks/dev-scoped-mint.service';
import type { DevTunnelRefusal } from '~/server/services/blocks/dev-tunnel-access.service';

/** App Dev Tunnel — bounds on the self-declared scope list stored on a session
 *  (defense-in-depth over the tRPC zod input bound; mirrors `block-tokens`'
 *  `z.array(z.string().min(1).max(64)).max(32)`). */
const DEV_TUNNEL_SCOPE_MAX_LEN = 64;
const DEV_TUNNEL_SCOPE_MAX_COUNT = 32;

/**
 * APP DEV TUNNEL — control-plane state + ephemeral Traefik route lifecycle.
 *
 * Generalizes the mod review sandbox (`apps-pipeline.service.ts` render +
 * `publish-request.service.ts` teardown) from "mod-bound, pending build" to
 * "author-bound, live sish tunnel". No DB migration: the state is short-TTL, keyed under
 * `system:blocks:dev-tunnel:*`. The credential, session, host and spend records are in
 * `sysRedis`; the per-user keys (the (user, block) pointer, the ban index and a start's client
 * keys) are on the cache cluster, where an evicted one acts as if absent: a lost pointer reads as no
 * tunnel, and a lost ban-index entry hides that tunnel from a ban until its hard TTL.
 *
 * DARK: every caller is gated by `app-blocks-dev-tunnel` (base off) upstream, so
 * none of this runs in prod until P3 flips the flag. The public `ssh -R` exposure
 * (sish listener on the shared proxy) is a separate P3 infra change — the
 * BROWSER-facing Traefik route render here is inert without it.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Idle timeout (no browser activity) before the reaper tears a tunnel down. */
export const DEV_TUNNEL_IDLE_SECONDS = 30 * 60; // 30m (design §9)
/** Hard max lifetime — the credential Redis keys carry this as their EX, so an
 *  orphaned tunnel self-expires from the authz path even if the reaper never
 *  runs; the reaper additionally deletes the k8s route. */
export const DEV_TUNNEL_HARD_SECONDS = 8 * 60 * 60; // 8h (design §9)

/** Per-dev-session cumulative Buzz ceiling (backstop over the block-token
 *  DEV_BUZZ_BUDGET_CAP + the untouched per-user daily cap). Bounds a runaway
 *  local submit loop within ONE dev session. Conservative default. */
export { DEV_TUNNEL_SESSION_BUZZ_CAP };

/** A route whose backing session record is CONFIRMED-ABSENT is only reaped once
 *  its k8s object is older than this. Closes the create-before-persist race:
 *  `startDevTunnel` renders the route (`renderDevTunnelRoute`) BEFORE it writes
 *  the session key, so a sweep landing in that window sees the route + a null
 *  record and would otherwise tear down a just-created tunnel. The render+write
 *  window is sub-second in practice; a 2-minute guard is ample slack while still
 *  reclaiming a genuinely orphaned route within ~2 sweeps. */
export const DEV_TUNNEL_REAP_MIN_AGE_SECONDS = 2 * 60; // 2m

const SYS_PREFIX = REDIS_SYS_KEYS.BLOCKS.DEV_TUNNEL;
const credKey = (fingerprint: string) => `${SYS_PREFIX}:cred:${fingerprint}` as const;
const sessionKey = (sessionId: string) => `${SYS_PREFIX}:session:${sessionId}` as const;
const hostKey = (host: string) => `${SYS_PREFIX}:host:${host}` as const;
// The per-user keys are on the cache cluster, tagged `{<userId>}` so LIST_DEV_TUNNEL, which
// writes the pointer and the index and reads the cancel mark, runs in one cluster slot.
const USER_PREFIX = REDIS_KEYS.BLOCKS.DEV_TUNNEL_USER;
const userBlockKey = (userId: number, blockId: string) =>
  `${USER_PREFIX}:user:{${userId}}:${blockId}` as const;
/**
 * A SET of the blockIds a user currently has a tunnel for.
 *
 * 🔴 EXISTS SO A BAN CAN ENUMERATE THEM. An EPHEMERAL (unsubmitted) app has no
 * `AppBlock` row, no publish request and no listing — the live tunnel session is the
 * ONLY server-side record that the app exists at all — and its page token
 * (`page_ephemeral-<blockId>`, `dev: true`, 4h) is held by the AUTHOR, i.e. exactly the
 * publisher a ban is meant to cut off. `userBlockKey` can answer "is THIS pair live"
 * but cannot list a user's pairs, and the alternative was a cluster-wide `SCAN` inside
 * the ban fan-out, which Bulk Ban would multiply. See
 * `blocks/publisher-ban-revocation.service.ts`.
 *
 * Carries the same hard-TTL as every other key here, refreshed on each add, so a member
 * missed by teardown cannot outlive the session it names by more than that window.
 */
const userTunnelIndexKey = (userId: number) => `${USER_PREFIX}:user-index:{${userId}}` as const;
const spendKey = (sessionId: string) => `${SYS_PREFIX}:spend:${sessionId}` as const;
/**
 * A caller's own key for one start (`StartDevTunnelParams.clientKey`): the session that start
 * opened, so a caller that gave up on its answer can still close it (`cancelDevTunnelStart`).
 */
const clientStartKey = (userId: number, clientKey: string) =>
  `${USER_PREFIX}:client-start:{${userId}}:${clientKey}` as const;
const clientCancelledKey = (userId: number, clientKey: string) =>
  `${USER_PREFIX}:client-cancelled:{${userId}}:${clientKey}` as const;
/**
 * App Assistant direct preview: a preview id that has had a session. Written by
 * `openDirectPreviewSession` once the open is counted and BEFORE any of the session's records, in
 * the user's slot, and never deleted by teardown: an id whose session ended must not open another
 * (`openDirectPreviewSession` answers `fresh` instead, and the runner rotates the id). Written
 * first so that an open which fails part-way (a record write, the listing) still leaves the id
 * marked: its teardown revokes the id, so a later session on it would be killed by that revoke.
 */
const directUsedKey = (userId: number, previewId: string) =>
  `${USER_PREFIX}:direct-used:{${userId}}:${previewId}` as const;
/**
 * How long a `used` marker lives: the session cap (the latest its session can end and queue a
 * revoke) plus the longest a queued per-session revoke is kept and retried
 * (PREVIEW_REVOKE_SESSION_MAX_AGE_MS). Shorter, and a revoke sent from the queue after the marker
 * expired could end a new session opened on the same id. Only a per-session revoke names an id;
 * a `"*"` revoke matches by its `issuedAt` instead, so its longer window does not apply here.
 */
export const DIRECT_USED_MARKER_SECONDS =
  DEV_TUNNEL_HARD_SECONDS + Math.ceil(PREVIEW_REVOKE_SESSION_MAX_AGE_MS / 1000);
/**
 * App Assistant direct preview: every live direct session's id, so the reaper can find them. A
 * direct session has no IngressRoute or Middleware, which is all the route sweep discovers.
 */
const directSessionsKey = `${USER_PREFIX}:direct-sessions` as const;
/** One bounded cache-cluster call; throws on a failure, a timeout or an open breaker. */
const cluster = <T>(fn: string, op: () => Promise<T>) => boundedClusterCall(`devTunnel.${fn}`, op);
/**
 * How long a start's client key is remembered: well past the moment a caller gives up on a start
 * (`RUNNER_DEV_TUNNEL_START_DEADLINE_MS` here, the runner's start timeout there), and nowhere near
 * the life of a tunnel.
 */
export const DEV_TUNNEL_CLIENT_KEY_SECONDS = 15 * 60;
/**
 * How long `/api/internal/app-assistant/dev-tunnel/start` takes, at most, to answer; past it, it
 * answers `unavailable` and cancels its own start (`cancelDevTunnelStart`). Mirrored as
 * `CIVITAI_START_DEADLINE_MS` in apps/assistant-runner/src/app-assistant/dev-tunnel.ts; keep them
 * in step.
 */
export const RUNNER_DEV_TUNNEL_START_DEADLINE_MS = 185_000;

/** Label every rendered k8s object carries so the reaper + teardown can sweep by
 *  selector and never touch a live app (live apps carry no dev-tunnel label). */
const DEV_TUNNEL_LABEL = 'civitai.com/dev-tunnel';
const DEV_TUNNEL_SESSION_LABEL = 'civitai.com/dev-tunnel-session';

// ---------------------------------------------------------------------------
// Record shapes
// ---------------------------------------------------------------------------

export type DevTunnelDeclaredAuth = 'block-token' | 'oauth';

export type DevTunnelSessionRecord = {
  sessionId: string;
  userId: number;
  blockId: string;
  host: string;
  fingerprint: string;
  createdAt: number; // unix seconds
  hardExpiresAt: number; // unix seconds
  spendCapBuzz: number;
  /** App Dev Tunnel — the self-declared scopes the CLI sent from the local
   *  `block.manifest.json` at tunnel start (raw-but-bounded; kept for forensics /
   *  "what did the dev declare"). NOT authoritative on its own — readers consume
   *  `grantedScopes`. ABSENT on an old-CLI session → treated as `[]`. */
  declaredScopes?: string[];
  /** App Dev Tunnel — `clampTunnelDeclaredScopes(declaredScopes)`, clamped ONCE at
   *  WRITE so an allowlist change can never retroactively widen a live session.
   *  The AUTHORITATIVE scope source for an UNSUBMITTED (no-pending-row) app's dev
   *  SSR `declaredScopes` + on-site mint. Readers re-clamp idempotently as
   *  defense-in-depth. ABSENT on an old-CLI session → treated as `[]` (read-only,
   *  no spend). */
  grantedScopes?: string[];
  /** The local manifest's `auth`, as the CLI read it; absent on an older CLI. */
  declaredAuth?: DevTunnelDeclaredAuth;
  /** The local manifest's `page.buzzBudgetPerGen`, as the starter read it: a positive
   *  integer (anything else is dropped at write). The DEFAULT per-call budget the
   *  on-site mint gives an UNSUBMITTED app, which has no server-side manifest to read
   *  it from; clamped to DEV_BUZZ_BUDGET_CAP at the mint. Absent on an older starter
   *  → the flat DEV_BUZZ_BUDGET_DEFAULT. */
  declaredBuzzBudget?: number;
  /** Last browser-activity marker (unix seconds), refreshed by the forwardAuth
   *  gate on each successful ENTRY-document hit (F3). The reaper reaps a session
   *  idle past DEV_TUNNEL_IDLE_SECONDS. ABSENT on a never-visited tunnel → the
   *  reaper falls back to `createdAt` so a CLI that dies before the browser ever
   *  loads still idle-reaps. */
  lastActivityAt?: number;
  /**
   * App Assistant direct preview: `"direct"` when the preview is served by the sandbox service's
   * preview gateway, with no tunnel: `host` is then a session host under
   * APP_ASSISTANT_PREVIEW_DOMAIN and `fingerprint` is empty. ABSENT on every tunnel session.
   */
  transport?: 'direct';
  /** App Assistant direct preview: the Sandbox preview id the session host carries. */
  previewId?: string;
};

/** The subset of the credential the sish authz callback needs. Stored separately
 *  keyed by pubkey fingerprint (the callback's lookup index). */
type DevTunnelCredentialRecord = {
  sessionId: string;
  userId: number;
  blockId: string;
  host: string;
  /** Full normalized SSH public key — the authz decision constant-time compares
   *  this against the presented `auth_key`. The fingerprint is only the index. */
  sshPublicKey: string;
  hardExpiresAt: number;
};

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** All dev-tunnel sub-keys share this template — a subtype of the branded
 *  sysRedis key union, so `sysRedis.get(key)` type-checks. */
type DevTunnelKey = `${typeof SYS_PREFIX}:${string}`;

async function readJson<T>(key: DevTunnelKey): Promise<T | null> {
  try {
    const raw = await withSysReadDeadline(sysRedis.get(key));
    if (!raw || typeof raw !== 'string') return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// NOTE (rebase resolution): the reaper's `ReapResult` contract + the reap
// session-read / apiserver-clock / idle helpers are defined together in the
// Reaper section below (this PR's superset version — idle-reap + ingressroute∪
// middleware union). #2928's parallel helpers here were dropped to keep a SINGLE
// canonical copy; the shared `readJson` above stays.

// ---------------------------------------------------------------------------
// Manifest builders (PURE — exported for shape tests)
// ---------------------------------------------------------------------------

export type DevTunnelManifestOpts = {
  host: string;
  sessionId: string;
  namespace: string;
  /** in-cluster forwardAuth address (the dev-tunnel-gate endpoint). */
  forwardAuthUrl: string;
  /** sish HTTP backend the reverse tunnel is bound behind. */
  sishBackend: string;
  /** Traefik LB IP the ephemeral `dev-<hex>.<APPS_DOMAIN>` DNS record targets.
   *  When set, the IngressRoute carries external-dns annotations so external-dns
   *  (source=traefik-proxy, domain civit.ai) creates the CF-proxied record — WITHOUT
   *  it the host is NXDOMAIN and the browser can't load the tunnel. Sourced from env
   *  (APPS_DEV_TUNNEL_INGRESS_TARGET, set per-environment) rather than hardcoded, so
   *  the origin IP is not committed here; unset ⇒ annotations omitted (no record). */
  ingressTarget?: string;
};

/** Build the ephemeral forwardAuth Middleware for a dev-tunnel host. The
 *  Middleware points Traefik at the dev-tunnel-gate endpoint, which requires the
 *  parent-minted author-bound entry token on the ENTRY document (T3). */
export function buildDevTunnelMiddleware(opts: DevTunnelManifestOpts) {
  // Name is a k8s RESOURCE name → must be DNS-1123 (no uppercase/`_` from the raw
  // bki_<ULID> sessionId). Labels below keep the raw sessionId (label values allow
  // them, and the reaper matches on the label).
  const name = `dev-tunnel-gate-${sessionResourceSuffix(opts.sessionId)}`;
  return {
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'Middleware',
    metadata: {
      name,
      namespace: opts.namespace,
      labels: {
        [DEV_TUNNEL_LABEL]: 'true',
        [DEV_TUNNEL_SESSION_LABEL]: opts.sessionId,
      },
    },
    spec: {
      forwardAuth: {
        address: opts.forwardAuthUrl,
        // Forward the headers the gate reasons over. Traefik always forwards
        // X-Forwarded-* + the ENTRY request's own Sec-Fetch-Dest.
        authResponseHeaders: ['X-Dev-User-Id'],
      },
    },
  } as const;
}

/** Build the ephemeral IngressRoute for a dev-tunnel host. Matches the exact
 *  `dev-<16hex>.<APPS_DOMAIN>` host (server-derived), gates with the forwardAuth
 *  Middleware, and routes to the sish HTTP backend. TLS via the existing
 *  `*.civit.ai` wildcard cert (default TLS store — no per-host cert). */
export function buildDevTunnelIngressRoute(opts: DevTunnelManifestOpts) {
  // k8s RESOURCE names → DNS-1123 (see sessionResourceSuffix). middlewareName MUST
  // derive identically to buildDevTunnelMiddleware's name so the route references the
  // Middleware that actually gets created. Labels keep the raw sessionId.
  const suffix = sessionResourceSuffix(opts.sessionId);
  const name = `dev-tunnel-${suffix}`;
  const middlewareName = `dev-tunnel-gate-${suffix}`;
  // Split the backend into host:port for the Traefik ExternalName-style service
  // reference is not needed — Traefik IngressRoute services reference an in-ns
  // Service by name+port. The sish backend is a Service in the sish namespace, so
  // we use a Traefik `services[].name` + `namespace`. Parse host/port defensively.
  const backend = parseBackend(opts.sishBackend);
  // external-dns (source=traefik-proxy, domain civit.ai) creates the CF-proxied DNS
  // record for the ephemeral host from THESE annotations — mirroring the per-app-block
  // routes (`<slug>.civit.ai`). Without them the host is NXDOMAIN and the browser can't
  // load the tunnel. Gated on ingressTarget (the Traefik LB IP, from env) so the origin
  // IP is not committed here; unset ⇒ no annotations ⇒ no record.
  // ⚠️ external-dns is `policy: upsert-only`, so deleting the route does NOT remove the
  // record — teardown/reap remove it themselves via `deleteDevTunnelDns` (called from
  // `deleteDevTunnelRoute`; outcome counted in `civitai_app_dev_tunnel_dns_gc_total`).
  const externalDnsAnnotations = opts.ingressTarget
    ? {
        'external-dns.alpha.kubernetes.io/hostname': opts.host,
        'external-dns.alpha.kubernetes.io/target': opts.ingressTarget,
        'external-dns.alpha.kubernetes.io/cloudflare-proxied': 'true',
      }
    : undefined;
  return {
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'IngressRoute',
    metadata: {
      name,
      namespace: opts.namespace,
      labels: {
        [DEV_TUNNEL_LABEL]: 'true',
        [DEV_TUNNEL_SESSION_LABEL]: opts.sessionId,
      },
      ...(externalDnsAnnotations ? { annotations: externalDnsAnnotations } : {}),
    },
    spec: {
      // Cloudflare pulls the civit.ai origin over HTTP :80 (Flexible SSL); a
      // websecure-only route is invisible to CF's port-80 origin request → 404.
      // Mirror the app-block IngressRoutes (web+websecure). The forwardAuth gate
      // middleware below is per-route, so naked-URL protection holds on both ports.
      // Traefik still serves TLS on `websecure` via its default cert (no `tls` key
      // needed — matches the proven-working app-block route shape).
      entryPoints: ['web', 'websecure'],
      routes: [
        {
          match: `Host(\`${opts.host}\`)`,
          kind: 'Rule',
          middlewares: [{ name: middlewareName, namespace: opts.namespace }],
          services: [
            {
              name: backend.service,
              namespace: backend.namespace,
              port: backend.port,
            },
          ],
        },
      ],
    },
  } as const;
}

/** Parse `http://sish-http.apps-dev-tunnel.svc.cluster.local:8080` (or a bare
 *  `service.namespace:port`) into the Traefik service reference parts. Defensive
 *  defaults keep a shape valid even for a terse backend string. */
function parseBackend(raw: string): { service: string; namespace: string; port: number } {
  const stripped = raw.replace(/^https?:\/\//, '');
  const [hostPart, portPart] = stripped.split(':');
  const port = Number(portPart ?? '8080') || 8080;
  const segs = hostPart.split('.');
  const service = segs[0] || 'sish-http';
  const namespace = segs[1] || 'apps-dev-tunnel';
  return { service, namespace, port };
}

function forwardAuthUrl(): string {
  // In-cluster address of the dev-tunnel-gate endpoint. Defaults to the civitai-web
  // internal Service; overridable via env for the real cluster wiring (P3).
  return (
    env.APPS_DEV_TUNNEL_FORWARDAUTH_URL ??
    'http://civitai-web.civitai.svc.cluster.local/api/internal/dev-tunnel-gate'
  );
}

function sishBackend(): string {
  return env.APPS_DEV_TUNNEL_SISH_BACKEND;
}

function manifestOpts(host: string, sessionId: string): DevTunnelManifestOpts {
  return {
    host,
    sessionId,
    namespace: env.APPS_DEV_TUNNEL_ROUTE_NAMESPACE,
    forwardAuthUrl: forwardAuthUrl(),
    sishBackend: sishBackend(),
    ingressTarget: env.APPS_DEV_TUNNEL_INGRESS_TARGET,
  };
}

// ---------------------------------------------------------------------------
// k8s apply / delete (thin, reuses apps-pipeline helpers)
// ---------------------------------------------------------------------------

/** DNS-1123-safe suffix from an opaque sessionId for use in k8s RESOURCE NAMES.
 *  `sessionId` is `bki_<ulid>` — Crockford base32 (UPPERCASE) with a `_` separator;
 *  k8s resource names forbid uppercase and `_` (RFC 1123 subdomain), so we lowercase
 *  + replace any non-`[a-z0-9-]` char and bound the length. Label VALUES, by
 *  contrast, DO permit uppercase/`_`, so labels keep the RAW sessionId (the reaper
 *  deletes routes by label selector, not by name). Used by the Job, Middleware, and
 *  IngressRoute names so they all agree. */
export function sessionResourceSuffix(sessionId: string): string {
  return sessionId
    .replace(/[^a-z0-9-]/gi, '-')
    .toLowerCase()
    .slice(0, 40);
}

/** DNS-1123 Job name for a session's route-apply Job. */
export function devTunnelApplyJobName(sessionId: string): string {
  return `dev-tunnel-apply-${sessionResourceSuffix(sessionId)}`;
}

/**
 * The bash script the route-apply Job runs. `kubectl apply`s the (fully
 * server-rendered) Middleware then IngressRoute from env-injected JSON — no
 * template ConfigMap, no envsubst. `kubectl apply` is create-or-update, so a
 * re-render of the same session is naturally idempotent. Pure + exported so the
 * shape stays locked in a unit test.
 */
export function buildDevTunnelApplyScript(): string {
  return `#!/usr/bin/env bash
set -euo pipefail
printf '%s' "\${MIDDLEWARE_JSON}" | kubectl apply -f -
printf '%s' "\${INGRESSROUTE_JSON}" | kubectl apply -f -
echo "dev-tunnel route applied"
`;
}

/**
 * Build the route-apply Job. CRITICAL (F1): runs as the narrowly-scoped
 * `apps-applier` ServiceAccount — the SAME SA the review sandbox renders through
 * (`triggerApplyReview`) — which HAS `create`/`patch` on traefik.io CRDs in
 * `civitai-apps` (review sandbox) AND, via the dev-tunnel-route-applier RoleBinding,
 * in `apps-dev-tunnel` (this feature's route namespace — same ns as the sish backend,
 * so Traefik accepts the service ref). Scoped to those two CRDs in those two
 * namespaces; it cannot touch anything else. The web-pod SA
 * (`civitai-web-apps-consumer`) grants only get/list/watch/delete on those CRDs,
 * so rendering the route DIRECTLY from the web pod 403'd (the untracked P3
 * functional blocker); it would ALSO be a security regression to broaden the
 * live web-pod SA to `create` (any civitai-web SSRF/RCE → arbitrary-IngressRoute
 * creation → hijack of live app hosts). The Job is the isolation boundary. The
 * web-pod SA (civitai-dp-prod `default`) CREATES the Job + LISTs/DELETEs routes on
 * teardown (deleteDevTunnelRoute / reapExpiredDevTunnels). Its RoleBinding in
 * apps-dev-tunnel currently grants the full CRD verb set (tracked hardening: narrow it
 * to read+delete); but allowCrossNamespace=false confines any IngressRoute it could
 * create there to apps-dev-tunnel services (sish only) — no live-app-host hijack.
 *
 * Pure + exported for a shape test.
 */
export function buildDevTunnelApplyJob(opts: {
  ns: string;
  jobName: string;
  sessionId: string;
  middleware: unknown;
  ingressRoute: unknown;
}) {
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: opts.jobName,
      namespace: opts.ns,
      labels: {
        app: opts.jobName,
        'civitai.com/role': 'apply-job',
        [DEV_TUNNEL_LABEL]: 'true',
        [DEV_TUNNEL_SESSION_LABEL]: opts.sessionId,
      },
    },
    spec: {
      backoffLimit: 2,
      // F1-1: a hung apply pod (restartPolicy:Never, stuck image pull / API
      // throttle) would never become terminal → never TTL-GC'd, and since each
      // re-mint uses a fresh sessionId→jobName the pre-delete-by-name can't reclaim
      // it → hung Jobs would accumulate. activeDeadlineSeconds guarantees the Job
      // becomes terminal (DeadlineExceeded) so ttlSecondsAfterFinished GCs it.
      // MUST be >= renderDevTunnelRoute's waitForApplyJob timeout (180s) so a
      // slow-but-succeeding cold image pull isn't killed before the wait observes
      // success (which would orphan a route the pod may have already applied).
      activeDeadlineSeconds: 200,
      // Short TTL after the Job reaches a terminal state (Complete/DeadlineExceeded).
      ttlSecondsAfterFinished: 300,
      template: {
        metadata: {
          labels: {
            'civitai.com/role': 'apply-job',
            [DEV_TUNNEL_LABEL]: 'true',
            [DEV_TUNNEL_SESSION_LABEL]: opts.sessionId,
          },
        },
        spec: {
          // The narrowly-scoped apply SA (has create on traefik CRDs; ns-locked).
          serviceAccountName: 'apps-applier',
          restartPolicy: 'Never',
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 65532,
            runAsGroup: 65532,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          containers: [
            {
              name: 'apply',
              image: 'alpine/k8s:1.34.0',
              imagePullPolicy: 'IfNotPresent',
              env: [
                { name: 'MIDDLEWARE_JSON', value: JSON.stringify(opts.middleware) },
                { name: 'INGRESSROUTE_JSON', value: JSON.stringify(opts.ingressRoute) },
              ],
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
              volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
              command: ['/bin/bash', '-c'],
              args: [buildDevTunnelApplyScript()],
              resources: {
                requests: { cpu: '50m', memory: '64Mi' },
                limits: { cpu: '250m', memory: '128Mi' },
              },
            },
          ],
          volumes: [{ name: 'tmp', emptyDir: { sizeLimit: '8Mi' } }],
        },
      },
    },
  };
}

/**
 * Render the ephemeral Traefik IngressRoute + forwardAuth Middleware for a
 * dev-tunnel host by dispatching a render-and-apply Job that runs as the scoped
 * `apps-applier` SA — the SAME mechanism the review sandbox uses (F1). The
 * web-pod SA only creates the Job + waits for it; the Job (apps-applier) is what
 * `kubectl apply`s the CRDs. Awaits the Job to Succeeded so `startDevTunnel` can
 * keep its "render FIRST → persist state only on success" contract (a failed
 * render throws → nothing is persisted → no orphan).
 */
export async function renderDevTunnelRoute(host: string, sessionId: string): Promise<void> {
  const target = await getDp1Target();
  const ns = env.APPS_KUBE_NAMESPACE;
  const opts = manifestOpts(host, sessionId);
  const mw = buildDevTunnelMiddleware(opts);
  const ir = buildDevTunnelIngressRoute(opts);
  const jobName = devTunnelApplyJobName(sessionId);
  const job = buildDevTunnelApplyJob({ ns, jobName, sessionId, middleware: mw, ingressRoute: ir });

  // Re-rendering the same session must restart the apply — delete a same-name Job
  // first (404 is fine). This is a Job DELETE, which the web-pod SA CAN do.
  await k8sFetch(
    target,
    `/apis/batch/v1/namespaces/${ns}/jobs/${jobName}?propagationPolicy=Background`,
    {
      method: 'DELETE',
    }
  ).then(async (r) => {
    if (!r.ok && r.status !== 404) {
      const body = await r.text().catch(() => '');
      throw new Error(`dev-tunnel pre-delete apply Job ${r.status}: ${body.slice(0, 200)}`);
    }
  });

  const res = await k8sFetch(target, `/apis/batch/v1/namespaces/${ns}/jobs`, {
    method: 'POST',
    body: JSON.stringify(job),
  });
  await unwrap<{ metadata: { name: string } }>(res);

  // F1-3: 180s tolerates a cold `alpine/k8s` image pull (the review-sandbox
  // reference waits ~6min). Kept < the Job's activeDeadlineSeconds (200s) so a
  // slow-but-succeeding pull is observed as success here before the Job's own
  // deadline fires — see buildDevTunnelApplyJob for the reconciliation.
  const outcome = await waitForApplyJob(jobName, { timeoutMs: 180_000, pollMs: 2_000 });
  if (outcome !== 'succeeded') {
    throw new Error(`dev-tunnel route apply Job ${outcome} (session ${sessionId})`);
  }
}

// ---------------------------------------------------------------------------
// Cloudflare orphan-DNS cleanup (best-effort — external-dns is upsert-only)
// ---------------------------------------------------------------------------
//
// external-dns runs `policy: upsert-only` on the civit.ai zone, so deleting a
// dev-tunnel IngressRoute leaves its `dev-<hex>.civit.ai` A record AND the
// external-dns ownership TXT registry records behind — with no GC they accumulate
// forever (a CF zone record-cap risk at scale). This best-effort deleter removes
// them via the Cloudflare API when a tunnel is torn down or reaped. It is OPT-IN
// (unset APPS_DEV_TUNNEL_CF_API_TOKEN ⇒ no-op, records linger as before) and NEVER
// throws — it must not break teardown/reap.

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
/** Per-call HTTP timeout — the CF API is best-effort, keep it snappy. */
const CF_CALL_TIMEOUT_MS = 5_000;
/** External-dns annotation carrying the ephemeral dev host on the IngressRoute. */
const EXTERNAL_DNS_HOSTNAME_ANNOTATION = 'external-dns.alpha.kubernetes.io/hostname';
/** SAFETY guard: only ever act on a well-formed ephemeral dev host
 *  `dev-<16hex>.<...>` — refuse anything else so a malformed/foreign host can
 *  never delete an unrelated CF record. Extends DEV_HOST_LABEL_REGEX (the label)
 *  to the full-host prefix; the queried names are `<host>` and `a-<host>`, both of
 *  which then necessarily start with `dev-`/`a-dev-`. */
const DEV_HOST_PREFIX_REGEX = /^dev-[a-f0-9]{16}\./;

/** The CF v4 response envelope. */
type CfEnvelope<T> = { success: boolean; result: T; errors?: unknown };

/** In-process cache of the resolved civit.ai zone id (only used on the lookup
 *  path — the env-provided id bypasses it). */
let cfZoneIdCache: string | null = null;

/** TEST-ONLY: reset the in-process zone-id cache between cases. */
export function __resetDevTunnelDnsCacheForTest(): void {
  cfZoneIdCache = null;
}

/** The registrable (last-two-label) domain of a host — the CF zone name. e.g.
 *  `dev-abc.civit.ai` → `civit.ai`. */
function registrableDomain(host: string): string {
  return host.split('.').slice(-2).join('.');
}

async function cfFetch(
  path: string,
  token: string,
  init: RequestInit,
  fetchImpl: typeof fetch
): Promise<Response> {
  return fetchImpl(`${CF_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(CF_CALL_TIMEOUT_MS),
  });
}

/** Resolve the CF zone id: prefer the env id; else look it up by name (once,
 *  cached). Returns null when it can't be resolved (the deleter then no-ops). */
async function resolveCfZoneId(
  domain: string,
  token: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  if (env.APPS_DEV_TUNNEL_CF_ZONE_ID) return env.APPS_DEV_TUNNEL_CF_ZONE_ID;
  if (cfZoneIdCache) return cfZoneIdCache;
  const res = await cfFetch(
    `/zones?name=${encodeURIComponent(domain)}`,
    token,
    { method: 'GET' },
    fetchImpl
  );
  if (!res.ok) return null;
  const body = (await res.json()) as CfEnvelope<Array<{ id?: string }>>;
  const id = body?.success ? body.result?.[0]?.id : undefined;
  if (typeof id === 'string' && id) {
    cfZoneIdCache = id;
    return id;
  }
  return null;
}

/** List the CF record ids (any type) whose name is exactly `name`. Returns null
 *  when the LIST itself failed — distinct from `[]` (listed fine, nothing there),
 *  so a broken lookup is not counted as "already gone". */
async function listCfRecordIds(
  zoneId: string,
  name: string,
  token: string,
  fetchImpl: typeof fetch
): Promise<string[] | null> {
  const res = await cfFetch(
    `/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}`,
    token,
    { method: 'GET' },
    fetchImpl
  );
  if (!res.ok) return null;
  const body = (await res.json()) as CfEnvelope<Array<{ id?: string }>>;
  if (!body?.success || !Array.isArray(body.result)) return null;
  return body.result
    .map((r) => r?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * Best-effort deletion of the orphan Cloudflare DNS records for a dev-tunnel
 * host. Removes EVERY record named `<host>` OR `a-<host>` (external-dns's A record
 * PLUS its TXT-registry ownership records — whose name is either the bare host or
 * the type-prefixed `a-<host>` form depending on external-dns version — so
 * deleting both names covers the A record + both TXT formats). No-op when
 * unconfigured; refuses any host that isn't a well-formed `dev-<16hex>.…`; NEVER
 * throws. `fetchImpl` is injected for testing (defaults to global fetch).
 *
 * Every call records exactly ONE `civitai_app_dev_tunnel_dns_gc_total{outcome}`:
 * `skipped` (unconfigured / zone unresolvable), `refused` (host failed the guard),
 * `deleted` (≥1 record, every DELETE ok), `none_found` (zone resolved, both LISTs
 * succeeded and matched nothing), `failed` (a LIST or DELETE failed, or a throw).
 */
export async function deleteDevTunnelDns(
  host: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  let outcome: DevTunnelDnsGcOutcome = 'failed';
  try {
    const token = env.APPS_DEV_TUNNEL_CF_API_TOKEN;
    if (!token) {
      outcome = 'skipped'; // feature off — records linger as before
      return;
    }
    if (!host || typeof host !== 'string' || !DEV_HOST_PREFIX_REGEX.test(host)) {
      // SAFETY: never touch a name that isn't a well-formed ephemeral dev host.
      outcome = 'refused';
      // eslint-disable-next-line no-console
      console.warn(JSON.stringify({ event: 'app-blocks.dev-tunnel.dns-gc.refused', host }));
      return;
    }
    const zoneId = await resolveCfZoneId(registrableDomain(host), token, fetchImpl);
    if (!zoneId) {
      outcome = 'skipped';
      return;
    }
    // The A record and BOTH external-dns TXT-registry name forms.
    const ids = new Set<string>();
    let allOk = true;
    for (const name of [host, `a-${host}`]) {
      const found = await listCfRecordIds(zoneId, name, token, fetchImpl);
      if (found === null) {
        allOk = false;
        continue;
      }
      for (const id of found) ids.add(id);
    }
    for (const id of ids) {
      const ok = await cfFetch(
        `/zones/${zoneId}/dns_records/${id}`,
        token,
        { method: 'DELETE' },
        fetchImpl
      )
        .then((r) => {
          if (!r.ok) {
            // eslint-disable-next-line no-console
            console.warn(
              JSON.stringify({
                event: 'app-blocks.dev-tunnel.dns-gc.delete-failed',
                host,
                id,
                status: r.status,
              })
            );
          }
          return r.ok;
        })
        .catch(() => false /* best-effort per-record delete */);
      if (!ok) allOk = false;
    }
    outcome = !allOk ? 'failed' : ids.size > 0 ? 'deleted' : 'none_found';
  } catch (e) {
    // Best-effort — a CF hiccup must NEVER break teardown/reap.
    outcome = 'failed';
    // eslint-disable-next-line no-console
    console.warn(
      JSON.stringify({
        event: 'app-blocks.dev-tunnel.dns-gc.error',
        host,
        error: (e as Error)?.message,
      })
    );
  } finally {
    // Guarded here as well as inside the recorder: a throw from `finally` would
    // replace the return and break this function's never-throws contract.
    try {
      recordDevTunnelDnsGc(outcome);
    } catch {
      /* never throw from telemetry */
    }
  }
}

/** Delete the ephemeral Traefik route for ONE session by label selector. Scoped
 *  to `civitai.com/dev-tunnel-session=<id>` so it can only ever touch THAT
 *  session's objects, never a live app. Best-effort + idempotent. Also best-effort
 *  GCs the orphan CF DNS record for the route host (external-dns is upsert-only, so
 *  it never removes the `dev-<hex>.civit.ai` record itself) — the host is read from
 *  the IngressRoute's external-dns hostname annotation, so cleanup runs iff a record
 *  was actually created (annotation present ⟺ ingressTarget was set at mint). */
export async function deleteDevTunnelRoute(sessionId: string): Promise<void> {
  const target = await getDp1Target();
  const ns = env.APPS_DEV_TUNNEL_ROUTE_NAMESPACE;
  const selector = encodeURIComponent(`${DEV_TUNNEL_SESSION_LABEL}=${sessionId}`);
  let devHost: string | undefined;
  const kinds: Array<{ listPath: string; itemPath: (n: string) => string }> = [
    {
      listPath: `/apis/traefik.io/v1alpha1/namespaces/${ns}/ingressroutes?labelSelector=${selector}`,
      itemPath: (n) => `/apis/traefik.io/v1alpha1/namespaces/${ns}/ingressroutes/${n}`,
    },
    {
      listPath: `/apis/traefik.io/v1alpha1/namespaces/${ns}/middlewares?labelSelector=${selector}`,
      itemPath: (n) => `/apis/traefik.io/v1alpha1/namespaces/${ns}/middlewares/${n}`,
    },
  ];
  for (const k of kinds) {
    try {
      const listRes = await k8sFetch(target, k.listPath, { method: 'GET' });
      if (!listRes.ok) continue;
      const list = await unwrap<{
        items?: Array<{ metadata?: { name?: string; annotations?: Record<string, string> } }>;
      }>(listRes);
      const items = list?.items ?? [];
      // Capture the ephemeral DNS host from the IngressRoute annotation (only the
      // IngressRoute carries it) for the post-delete CF GC.
      for (const it of items) {
        const h = it?.metadata?.annotations?.[EXTERNAL_DNS_HOSTNAME_ANNOTATION];
        if (!devHost && typeof h === 'string' && h) devHost = h;
      }
      const names = items
        .map((it) => it?.metadata?.name)
        .filter((n): n is string => typeof n === 'string' && n.length > 0);
      for (const name of names) {
        await k8sFetch(target, `${k.itemPath(name)}?propagationPolicy=Background`, {
          method: 'DELETE',
        }).catch(() => {
          /* best-effort */
        });
      }
    } catch {
      /* a single kind failing must not abort the sweep */
    }
  }
  // Best-effort orphan-DNS GC AFTER the k8s objects are gone — never blocks/fails
  // teardown. No annotation ⇒ no record was created ⇒ nothing to clean.
  if (devHost) await deleteDevTunnelDns(devHost).catch(() => {});
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export type StartDevTunnelParams = {
  userId: number;
  blockId: string;
  /** The CLI's ephemeral SSH public key (raw OpenSSH line). */
  sshPublicKey: string;
  /** App Dev Tunnel — the self-declared scopes from the caller's local
   *  `block.manifest.json` (already zod-bounded by the tRPC input; sanitized again
   *  here). Stored raw + clamped on the session so an UNSUBMITTED app can mint a
   *  dev token carrying them. The caller (tRPC proc) has ALREADY gated author +
   *  ownership + flags; these scopes are NOT an authz input — they are clamped to
   *  the tunnel allowlist and re-gated at the mint. Omitted/absent → read-only. */
  declaredScopes?: string[];
  declaredAuth?: DevTunnelDeclaredAuth;
  /** The local manifest's `page.buzzBudgetPerGen` (see `DevTunnelSessionRecord`). */
  declaredBuzzBudget?: number;
  /**
   * The caller's own key for this start (App Assistant's runner sends one). A start cancelled under
   * it (`cancelDevTunnelStart`), before or while it runs, opens nothing or closes what it opened,
   * and throws `DEV_TUNNEL_START_CANCELLED`.
   */
  clientKey?: string;
};

export type StartDevTunnelResult = {
  sessionId: string;
  host: string;
  /** The URL the dev opens in their own browser. */
  url: string;
  expiresAt: number;
  spendCapBuzz: number;
  /** The sish server's SSH HOST public key (non-secret OpenSSH line) so the CLI
   *  can PIN it on the `ssh -R` hop (R1). Empty string when unconfigured — the
   *  CLI MUST fail closed (refuse to connect) rather than ignore the host key. */
  sshHostPublicKey: string;
};

/** What `startDevTunnel` throws for a public key that does not parse — the one caller mistake it
 *  throws on; every other throw is the route render failing. */
export const INVALID_SSH_PUBLIC_KEY = 'invalid SSH public key';
/** What `startDevTunnel` throws for a start its caller cancelled (`cancelDevTunnelStart`). */
export const DEV_TUNNEL_START_CANCELLED = 'dev tunnel start cancelled';

/** The self-declared scopes, sanitized: strings only, trimmed, deduped, bounded. */
function sanitizeDeclaredScopes(raw: unknown): string[] {
  return Array.isArray(raw)
    ? Array.from(
        new Set(
          raw
            .filter((s): s is string => typeof s === 'string')
            .map((s) => s.trim())
            .filter((s) => s.length > 0 && s.length <= DEV_TUNNEL_SCOPE_MAX_LEN)
        )
      ).slice(0, DEV_TUNNEL_SCOPE_MAX_COUNT)
    : [];
}

/**
 * What a session record holds of what its starter declared from the local manifest: the
 * sanitized scopes, their clamp, the auth, and the per-generation budget. The ONE
 * derivation both session writers (`startDevTunnel`, `openDirectPreviewSession`) use, so
 * a tunnel and a direct preview of the same manifest cannot carry different grants.
 */
function declaredSessionFields(params: {
  declaredScopes?: string[];
  declaredAuth?: DevTunnelDeclaredAuth;
  declaredBuzzBudget?: number;
}): Pick<
  DevTunnelSessionRecord,
  'declaredScopes' | 'grantedScopes' | 'declaredAuth' | 'declaredBuzzBudget'
> {
  // Clamped ONCE at WRITE (`clampTunnelDeclaredScopes`) so the stored `grantedScopes`
  // is what every reader grants — an allowlist change can never retroactively widen a
  // live session, and a reader that forgets to re-clamp still gets an already-safe set.
  const declaredScopes = sanitizeDeclaredScopes(params.declaredScopes);
  const declaredBuzzBudget = parseBuzzBudgetPerGen(params.declaredBuzzBudget);
  return {
    declaredScopes,
    grantedScopes: clampTunnelDeclaredScopes(declaredScopes),
    ...(params.declaredAuth === 'oauth' || params.declaredAuth === 'block-token'
      ? { declaredAuth: params.declaredAuth }
      : {}),
    ...(declaredBuzzBudget !== undefined ? { declaredBuzzBudget } : {}),
  };
}

/**
 * Whether the start under `clientKey` was already cancelled when it began: an early way out, so
 * a cancelled start renders nothing. Not the check that decides: the script that lists a tunnel
 * re-reads the mark as it writes (`LIST_DEV_TUNNEL`), so a mark this cannot read counts as none.
 */
async function isStartCancelled(userId: number, clientKey: string): Promise<boolean> {
  try {
    const mark = await cluster('isStartCancelled', () =>
      redis.get(clientCancelledKey(userId, clientKey))
    );
    return mark !== null && mark !== undefined;
  } catch {
    return false;
  }
}

/**
 * Mint a dev-tunnel credential + host, render the ephemeral Traefik route, and
 * persist the session state in Redis. Enforces ONE active tunnel per (user,
 * blockId): a prior session for the same pair is torn down first (route + keys).
 *
 * The caller (the tRPC procedure) has ALREADY gated author + ownership + all
 * flags — this function trusts `userId`/`blockId` as authorized and never
 * re-derives authz from client input.
 */
export async function startDevTunnel(params: StartDevTunnelParams): Promise<StartDevTunnelResult> {
  const normalizedKey = normalizeSshPublicKey(params.sshPublicKey);
  if (!normalizedKey) throw new Error(INVALID_SSH_PUBLIC_KEY);
  const fingerprint = fingerprintSshPublicKey(normalizedKey);
  if (!fingerprint) throw new Error(INVALID_SSH_PUBLIC_KEY);
  const { clientKey } = params;
  if (clientKey && (await isStartCancelled(params.userId, clientKey)))
    throw new Error(DEV_TUNNEL_START_CANCELLED);

  // Tear down any existing tunnel for this (user, block) so a re-run doesn't
  // orphan a route/credential.
  await stopDevTunnelForUserBlock(params.userId, params.blockId).catch(() => {});

  const sessionId = newBlockInstanceId(); // `bki_<ulid>` — opaque, unique
  const host = `${generateDevHostLabel()}.${env.APPS_DOMAIN}`;
  const created = nowSec();
  const hardExpiresAt = created + DEV_TUNNEL_HARD_SECONDS;

  const session: DevTunnelSessionRecord = {
    sessionId,
    userId: params.userId,
    blockId: params.blockId,
    host,
    fingerprint,
    createdAt: created,
    hardExpiresAt,
    spendCapBuzz: DEV_TUNNEL_SESSION_BUZZ_CAP,
    // App Dev Tunnel — the self-declared scopes (sanitized: defense-in-depth over the
    // tRPC zod bound), their clamp, the auth and the per-generation budget.
    ...declaredSessionFields(params),
    // Seed the idle marker at mint so a never-visited tunnel still idle-reaps
    // (createdAt fallback in the reaper covers an absent field too).
    lastActivityAt: created,
  };
  const credential: DevTunnelCredentialRecord = {
    sessionId,
    userId: params.userId,
    blockId: params.blockId,
    host,
    sshPublicKey: normalizedKey,
    hardExpiresAt,
  };

  // Render the Traefik route FIRST — if it fails we never persist state, so a
  // failed mint leaves nothing behind.
  await renderDevTunnelRoute(host, sessionId);

  await persistSession(session, credential, clientKey);

  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({
      event: 'app-blocks.dev-tunnel.start',
      sessionId,
      userId: params.userId,
      blockId: params.blockId,
      host,
      expiresAt: hardExpiresAt,
    })
  );

  return {
    sessionId,
    host,
    url: `${(env.NEXTAUTH_URL ?? 'https://civitai.com').replace(/\/$/, '')}/apps/dev/${
      params.blockId
    }`,
    expiresAt: hardExpiresAt,
    spendCapBuzz: DEV_TUNNEL_SESSION_BUZZ_CAP,
    // R1: hand the CLI the sish host pubkey to pin. Empty when unconfigured (the
    // CLI fails closed). Non-secret, so it rides the mint response directly.
    sshHostPublicKey: env.APPS_DEV_TUNNEL_SSH_HOST_PUBKEY ?? '',
  };
}

/**
 * Persists a session the caller has built: its records, then its listing (the (user, block)
 * pointer and the ban index; for a direct session also its place in the reaper's direct-session
 * set). The one writer both a tunnel start and a direct preview session go through. Throws,
 * after tearing the session down, when any write fails or the start was cancelled
 * (`DEV_TUNNEL_START_CANCELLED`).
 *
 * `credential` is the sish authz record; a direct session has none.
 */
async function persistSession(
  session: DevTunnelSessionRecord,
  credential: DevTunnelCredentialRecord | null,
  clientKey?: string
): Promise<void> {
  const { sessionId, host } = session;
  // Every write settles before any failure is acted on, so the teardown below runs after the
  // last of them: a credential the sish authz accepts must not outlive a start that failed.
  const persisted = await Promise.allSettled([
    ...(credential
      ? [
          sysRedis.set(credKey(session.fingerprint), JSON.stringify(credential), {
            EX: DEV_TUNNEL_HARD_SECONDS,
          }),
        ]
      : []),
    sysRedis.set(sessionKey(sessionId), JSON.stringify(session), { EX: DEV_TUNNEL_HARD_SECONDS }),
    sysRedis.set(hostKey(host), sessionId, { EX: DEV_TUNNEL_HARD_SECONDS }),
    ...(clientKey
      ? [
          cluster('start.clientKey', () =>
            redis.set(clientStartKey(session.userId, clientKey), sessionId, {
              EX: DEV_TUNNEL_CLIENT_KEY_SECONDS,
            })
          ),
        ]
      : []),
  ]);
  // Counted before any teardown below, which decrements the same gauge.
  recordDevTunnelMint();
  const failed = persisted.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) {
    await teardownSession(session, 'stop');
    throw failed.reason;
  }

  // The (user, block) pointer and the ban index are written by ONE script that writes neither
  // once this start is cancelled: a check and a write made apart let a cancel land between them.
  // This start records its session under its key and THEN runs the script; a cancel sets the
  // mark and THEN reads the key, so at least one of the two sees the other's write.
  let listed: boolean;
  try {
    listed =
      session.transport === 'direct'
        ? await listDirectSession(session)
        : await listDevTunnel(session, clientKey);
  } catch {
    // Fail CLOSED: an unlisted tunnel is invisible to a ban, and the caller can retry a start.
    await teardownSession(session, 'stop');
    throw new Error('dev tunnel could not be listed');
  }
  if (!listed) {
    await teardownSession(session, 'stop');
    throw new Error(DEV_TUNNEL_START_CANCELLED);
  }
}

/**
 * Writes the (user, block) pointer and adds the block to the user's ban index (with a TTL floor),
 * unless the start's cancel mark (KEYS[3], when given) exists: then it writes nothing. 1 when it
 * wrote, 0 when cancelled.
 *
 * The index's SADD and its TTL floor are in this one script, never a SADD + EXPIRE pair: the pair
 * could land the SADD and drop the EXPIRE on a failover, leaving a TTL-less set that every later
 * ban would emit a `page_ephemeral-<blockId>` marker for. The floor (GE) means a concurrent start
 * cannot shorten the set beneath a member that needs it.
 */
const LIST_DEV_TUNNEL = `
  if KEYS[3] and redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
  redis.call('SADD', KEYS[2], ARGV[3])
  if redis.call('TTL', KEYS[2]) < tonumber(ARGV[2]) then redis.call('EXPIRE', KEYS[2], ARGV[2]) end
  return 1
`;

/** `LIST_DEV_TUNNEL` for a session: false when its start was cancelled. Throws on a Redis error. */
async function listDevTunnel(
  session: DevTunnelSessionRecord,
  clientKey?: string
): Promise<boolean> {
  const reply = await cluster('list', () =>
    redis.eval(LIST_DEV_TUNNEL, {
      keys: [
        userBlockKey(session.userId, session.blockId),
        userTunnelIndexKey(session.userId),
        ...(clientKey ? [clientCancelledKey(session.userId, clientKey)] : []),
      ],
      arguments: [session.sessionId, String(DEV_TUNNEL_HARD_SECONDS), session.blockId],
    })
  );
  return Number(reply) === 1;
}

/** SADD to the direct-session set, with the same TTL floor as the ban index. */
const ADD_DIRECT_SESSION = `
  redis.call('SADD', KEYS[1], ARGV[1])
  if redis.call('TTL', KEYS[1]) < tonumber(ARGV[2]) then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
  return 1
`;

/**
 * Lists a direct session (`LIST_DEV_TUNNEL`, with no cancel mark: it has no client key), then adds
 * it to the reaper's direct-session set. The set's key is not in the user's slot, so it is a
 * second call, made AFTER the session record exists: the reaper reads a member whose record is
 * absent as expired, never as one being written. Throws on a Redis error (the caller tears the
 * session down: one the reaper cannot find must not stay open). The preview id's `used` marker is
 * not written here: `openDirectPreviewSession` wrote it before any record.
 */
async function listDirectSession(session: DevTunnelSessionRecord): Promise<boolean> {
  if (!session.previewId) throw new Error('a direct session needs its preview id');
  if (!(await listDevTunnel(session))) return false;
  await cluster('addDirect', () =>
    redis.eval(ADD_DIRECT_SESSION, {
      keys: [directSessionsKey],
      arguments: [session.sessionId, String(DEV_TUNNEL_HARD_SECONDS)],
    })
  );
  return true;
}

/**
 * Removes the session's (user, block) pointer, but only while it still names this session: another
 * start of the same app may have taken it since (a newer, live tunnel). True when it was this
 * session's and is now gone; false when it named another session, was already gone, or could not
 * be read (left alone: a pointer to a closed session reads as no tunnel).
 */
async function releaseUserBlockPointer(session: DevTunnelSessionRecord): Promise<boolean> {
  try {
    return await cluster('releasePointer', () =>
      delIfValue(redis, userBlockKey(session.userId, session.blockId), session.sessionId)
    );
  } catch {
    return false;
  }
}

/** Delete all state + the route for a session (used by stop + reap). Best-effort;
 *  never throws. `reason` labels the teardown metric.
 *
 *  A direct preview session has no route or DNS record to delete. Instead it leaves the reaper's
 *  direct-session set and its preview id is revoked at the preview gateway (tried now, queued
 *  for the reaper on failure), so the session host stops serving. Its `used` marker stays. */
async function teardownSession(
  session: DevTunnelSessionRecord,
  reason: DevTunnelTeardownReason
): Promise<void> {
  const direct = session.transport === 'direct';
  if (!direct) await deleteDevTunnelRoute(session.sessionId).catch(() => undefined);
  const [ownedPointer] = await Promise.all([
    releaseUserBlockPointer(session),
    sysRedis.del(credKey(session.fingerprint)).catch(() => {}),
    sysRedis.del(sessionKey(session.sessionId)).catch(() => {}),
    sysRedis.del(hostKey(session.host)).catch(() => {}),
    sysRedis.del(spendKey(session.sessionId)).catch(() => {}),
  ]);
  // The block leaves the ban index only with its own pointer: one naming another session is a
  // newer live tunnel of the same app, which a ban must still find.
  // A try/catch, not a trailing `.catch()`: it also swallows a synchronous throw (a client without
  // the method), and an index write must never break teardown.
  if (ownedPointer)
    try {
      await cluster('unlist', () =>
        redis.sRem(userTunnelIndexKey(session.userId), session.blockId)
      );
    } catch {
      // best-effort
    }
  if (direct) {
    try {
      await cluster('unlistDirect', () => redis.sRem(directSessionsKey, session.sessionId));
    } catch {
      // best-effort: the sweep drops a member whose record is gone
    }
    if (session.previewId)
      await revokePreviewSession({
        userId: session.userId,
        previewId: session.previewId,
        reason: `teardown:${reason}`,
      });
  }
  recordDevTunnelTeardown(reason);
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({
      event: 'app-blocks.dev-tunnel.stop',
      sessionId: session.sessionId,
      userId: session.userId,
      blockId: session.blockId,
      // A direct session host is the session's credential: logged only as a hash.
      ...(direct
        ? { hostHash: previewHostHash(session.host), transport: 'direct' }
        : { host: session.host }),
      reason,
    })
  );
}

/** Stop a dev tunnel by sessionId, but ONLY if it belongs to `userId` (defence:
 *  a caller can never tear down another author's tunnel). Returns true if a
 *  session was found + torn down. */
export async function stopDevTunnel(userId: number, sessionId: string): Promise<boolean> {
  return (await stopOwnDevTunnel(userId, sessionId)) === 'stopped';
}

/**
 * `stopDevTunnel`, telling a session that is not there (or not `userId`'s) apart from one that
 * could not be READ just now — which `stopDevTunnel` reports as `false`, i.e. "nothing to close".
 * For a caller that retries (App Assistant's server runner): `unavailable` means nothing was
 * closed and the tunnel may still be live, so ask again.
 */
export async function stopOwnDevTunnel(
  userId: number,
  sessionId: string
): Promise<'stopped' | 'not_found' | 'unavailable'> {
  const read = await readSessionForReap(sessionId);
  if (read.status === 'error') return 'unavailable';
  if (read.status === 'absent' || read.session.userId !== userId) return 'not_found';
  await teardownSession(read.session, 'stop');
  return 'stopped';
}

/**
 * Cancels `userId`'s start under `clientKey`, whether it is still running, has finished, or never
 * came: a running one closes what it opens (`startDevTunnel`), and a finished one's tunnel is
 * closed here. For a caller that gave up on a start's answer (it timed out, or its reply ended),
 * which so never learned the session id. Idempotent; `unavailable` means the cancel could not be
 * recorded, so a start still running may yet open a tunnel: ask again.
 */
export async function cancelDevTunnelStart(
  userId: number,
  clientKey: string
): Promise<'stopped' | 'not_found' | 'unavailable'> {
  // The mark first, then the read: the order `startDevTunnel` relies on (see its end).
  try {
    await cluster('cancel.mark', () =>
      redis.set(clientCancelledKey(userId, clientKey), '1', {
        EX: DEV_TUNNEL_CLIENT_KEY_SECONDS,
      })
    );
  } catch {
    return 'unavailable';
  }
  let sessionId: unknown;
  try {
    sessionId = await cluster('cancel.read', () => redis.get(clientStartKey(userId, clientKey)));
  } catch {
    return 'unavailable';
  }
  if (!sessionId || typeof sessionId !== 'string') return 'not_found';
  return stopOwnDevTunnel(userId, sessionId);
}

/** Stop whatever active tunnel exists for a (user, block) pair (used by
 *  startDevTunnel to reclaim the single active slot, and by stopDevTunnel by
 *  blockId). */
export async function stopDevTunnelForUserBlock(userId: number, blockId: string): Promise<boolean> {
  // The user-block index stores a BARE sessionId string (not JSON).
  const sessionId = await cluster('pointer', () => redis.get(userBlockKey(userId, blockId))).catch(
    () => null
  );
  if (!sessionId || typeof sessionId !== 'string') return false;
  return stopDevTunnel(userId, sessionId);
}

/**
 * The blockIds this user currently has tunnels for.
 *
 * 🔴 READ BY THE BAN WRITER, AND IT DELIBERATELY DOES NOT CROSS-CHECK EACH MEMBER
 * against `getActiveDevTunnel`. The consumer turns each id into a revocation marker: a
 * STALE member costs one harmless Redis `SET` under an id no token carries, while a
 * dropped LIVE member leaves a banned author's 4h token authenticating. The two errors
 * are not symmetric, so this errs wide. Anything stale ages out with the set's TTL.
 *
 * ⚠️ Tunnels started BEFORE this index shipped are not in it. They age out with
 * `DEV_TUNNEL_HARD_SECONDS`; until then a ban cannot see them.
 *
 * Fails to an EMPTY LIST on a Redis error — the ban must not be failable by this read.
 * That is a coverage gap, not a refusal, and it matches how every other leg of the ban
 * fan-out degrades.
 */
export async function listActiveDevTunnelBlockIds(userId: number): Promise<string[]> {
  try {
    const members = await cluster('listActive', () => redis.sMembers(userTunnelIndexKey(userId)));
    return Array.isArray(members) ? members.filter((m): m is string => typeof m === 'string') : [];
  } catch {
    return [];
  }
}

/** Resolve the active dev-tunnel session for a (user, block), for the SSR route +
 *  the status procedure. Returns null when none is active. */
export async function getActiveDevTunnel(
  userId: number,
  blockId: string
): Promise<DevTunnelSessionRecord | null> {
  const sessionId = await cluster('pointer', () => redis.get(userBlockKey(userId, blockId))).catch(
    () => null
  );
  if (!sessionId || typeof sessionId !== 'string') return null;
  const session = await readJson<DevTunnelSessionRecord>(sessionKey(sessionId));
  // Cross-check ownership + freshness (fail-closed on a stale/foreign index).
  if (!session || session.userId !== userId || session.blockId !== blockId) return null;
  if (session.host && !isValidSessionHost(session, sessionHostDomains())) return null;
  if (session.hardExpiresAt <= nowSec()) return null;
  return session;
}

/**
 * Refresh a session's idle marker on browser activity (F3). Called by the
 * forwardAuth gate on each successful ENTRY-document hit. Resolves the session
 * from the dev host, stamps `lastActivityAt = now`, and re-persists the session
 * key WITHOUT extending the hard-TTL: the EX is recomputed as the REMAINING time
 * until `hardExpiresAt`, so activity can never push a tunnel past its 8h hard
 * cap. Best-effort — a Redis hiccup here must never fail the gate decision (the
 * auth response is already sent), so it swallows all errors and is a no-op past
 * the hard expiry (the reaper then collects the route).
 */
export async function touchDevTunnelActivity(host: string): Promise<void> {
  if (!host || typeof host !== 'string') return;
  try {
    const sessionId = await withSysReadDeadline(sysRedis.get(hostKey(host)));
    if (!sessionId || typeof sessionId !== 'string') return;
    const session = await readJson<DevTunnelSessionRecord>(sessionKey(sessionId));
    if (!session) return;
    await stampSessionActivity(session);
  } catch {
    /* best-effort idle refresh — never throw into the gate */
  }
}

/**
 * Stamp `lastActivityAt = now` on a session the caller has already read, WITHOUT extending the
 * hard-TTL: the EX is the time REMAINING until `hardExpiresAt`, so activity can never push a tunnel
 * past its 8h cap. Returns the stamp, or null past the hard cap (not re-persisted: that would
 * resurrect an expired session / set a non-positive EX; the reaper + hard-TTL collect it).
 *
 * `XX`: only overwrites a key that still exists, so a stamp racing a teardown (which deletes the
 * key between our read and this write) cannot resurrect the record of a stopped tunnel.
 */
async function stampSessionActivity(session: DevTunnelSessionRecord): Promise<number | null> {
  const now = nowSec();
  const remaining = session.hardExpiresAt - now;
  if (remaining <= 0) return null;
  const updated: DevTunnelSessionRecord = { ...session, lastActivityAt: now };
  const written = await sysRedis.set(sessionKey(session.sessionId), JSON.stringify(updated), {
    EX: remaining,
    XX: true,
  });
  return written === null ? null : now;
}

export type DevTunnelKeepAlive =
  | { status: 'kept'; lastActivityAt: number; hardExpiresAt: number }
  /** No such session, it is not `userId`'s, or it is past its hard cap — one answer for all
   *  three, so a caller learns nothing about a session that is not its own. */
  | { status: 'not_found' }
  /** The session could not be read just now (Redis error): nothing was changed; ask again. */
  | { status: 'unavailable' };

/**
 * Keep `userId`'s tunnel `sessionId` from idling out: the same idle stamp a browser visit makes
 * (`touchDevTunnelActivity`), for a caller with no browser on the tunnel — App Assistant's server
 * runner, while a run is in progress. Never extends the 8h hard cap. Once the calls stop, the
 * normal idle window (DEV_TUNNEL_IDLE_SECONDS) runs from the last one.
 *
 * Ownership-checked like `stopDevTunnel`: a caller can never keep another author's tunnel alive.
 */
export async function keepAliveDevTunnel(
  userId: number,
  sessionId: string
): Promise<DevTunnelKeepAlive> {
  const read = await readSessionForReap(sessionId);
  if (read.status === 'error') return { status: 'unavailable' };
  if (read.status === 'absent') return { status: 'not_found' };
  const session = read.session;
  if (session.userId !== userId) return { status: 'not_found' };
  let stamped: number | null;
  try {
    stamped = await stampSessionActivity(session);
  } catch {
    return { status: 'unavailable' };
  }
  if (stamped === null) return { status: 'not_found' };
  return { status: 'kept', lastActivityAt: stamped, hardExpiresAt: session.hardExpiresAt };
}

/**
 * Keep `userId`'s tunnel at `host` from idling out, whoever opened it: a run, the page's Restart
 * preview, or the browser. The same stamp as `keepAliveDevTunnel`, for a caller that does not hold
 * the tunnel's id because it did not open it, but can see which host the app's sandbox is connected
 * to right now (the runner reads it from the sandbox's own `tunnel_status`), so only a tunnel that
 * is actually being served is kept.
 *
 * Ownership-checked like `keepAliveDevTunnel`: the record the host names must be `userId`'s and
 * still be at that host. `not_found` covers no such tunnel, another author's, and one past its
 * hard cap, so a caller learns nothing about a tunnel that is not its own. A direct preview session
 * host is `not_found` here too, its own session included.
 */
export async function keepAliveDevTunnelAtHost(
  userId: number,
  host: string
): Promise<DevTunnelKeepAlive> {
  // Tunnel hosts only. A direct session host is the session's credential, so this path never
  // takes one (it would land in the keepalive's request logs); a direct session is kept alive by
  // its block id (`keepAliveDevTunnelForUserBlock`).
  const domains = sessionHostDomains();
  if (sessionHostKind(host, domains) !== 'tunnel') return { status: 'not_found' };
  let sessionId: unknown;
  try {
    sessionId = await withSysReadDeadline(sysRedis.get(hostKey(host)));
  } catch {
    return { status: 'unavailable' };
  }
  if (!sessionId || typeof sessionId !== 'string') return { status: 'not_found' };
  const read = await readSessionForReap(sessionId);
  if (read.status === 'error') return { status: 'unavailable' };
  if (read.status === 'absent') return { status: 'not_found' };
  const session = read.session;
  if (session.userId !== userId || session.host !== host || !isValidSessionHost(session, domains))
    return { status: 'not_found' };
  let stamped: number | null;
  try {
    stamped = await stampSessionActivity(session);
  } catch {
    return { status: 'unavailable' };
  }
  if (stamped === null) return { status: 'not_found' };
  return { status: 'kept', lastActivityAt: stamped, hardExpiresAt: session.hardExpiresAt };
}

/**
 * True when `host` is the host of a session the platform opened and that is live right now: a dev
 * tunnel (`dev-<16hex>.<APPS_DOMAIN>`) or an App Assistant direct preview (a session label under
 * APP_ASSISTANT_PREVIEW_DOMAIN). Read for block CORS (`block-scope.middleware.ts`), so an app
 * running in its preview can call the block REST routes as the published app does.
 *
 * An exact lookup, never a domain-suffix match: the host must have a session's shape, its host
 * record (`hostKey`, written by `persistSession` and deleted by `teardownSession`) must name a
 * session, and that session's record must still carry this same host and be inside its hard cap.
 * The shape check comes first, so an arbitrary origin costs no Redis read. Fails closed: a read
 * error, a missing or foreign record and an expired one all answer false. Never throws.
 *
 * A direct session host is that session's credential: callers must not log it in full
 * (`previewHostHash`).
 */
export async function isActiveSessionHost(host: string): Promise<boolean> {
  const domains = sessionHostDomains();
  if (!sessionHostKind(host, domains)) return false;
  let sessionId: unknown;
  try {
    sessionId = await withSysReadDeadline(sysRedis.get(hostKey(host)));
  } catch {
    return false;
  }
  if (!sessionId || typeof sessionId !== 'string') return false;
  const read = await readSessionForReap(sessionId);
  if (read.status !== 'ok') return false;
  const { session } = read;
  return (
    !!session &&
    typeof session === 'object' &&
    session.host === host &&
    isValidSessionHost(session, domains) &&
    session.hardExpiresAt > nowSec()
  );
}

/**
 * The session for `userId`'s (user, block) pointer, telling "none" apart from "could not read".
 * Ownership, block and the hard cap are checked as `getActiveDevTunnel` does.
 */
async function readOwnSessionForUserBlock(userId: number, blockId: string): Promise<ReaperRead> {
  let sessionId: unknown;
  try {
    sessionId = await cluster('pointer', () => redis.get(userBlockKey(userId, blockId)));
  } catch {
    return { status: 'error' };
  }
  if (!sessionId || typeof sessionId !== 'string') return { status: 'absent' };
  const read = await readSessionForReap(sessionId);
  if (read.status !== 'ok') return read;
  const { session } = read;
  if (session.userId !== userId || session.blockId !== blockId) return { status: 'absent' };
  if (session.hardExpiresAt <= nowSec()) return { status: 'absent' };
  return read;
}

/**
 * Keep `userId`'s session for `blockId` from idling out, whichever transport it uses: the same
 * stamp as `keepAliveDevTunnel`, for App Assistant's runner, which knows the app's block id but,
 * for a direct preview, holds no session id or host it could name (there is no sandbox-side
 * tunnel to ask). Never creates anything and never extends the 8 h hard cap.
 *
 * `transport: 'direct'` keeps only a direct session: a tunnel session for the pair is left alone
 * and answered `not_found`, as if there were none.
 */
export async function keepAliveDevTunnelForUserBlock(
  userId: number,
  blockId: string,
  { transport }: { transport?: 'direct' } = {}
): Promise<DevTunnelKeepAlive> {
  const read = await readOwnSessionForUserBlock(userId, blockId);
  if (read.status === 'error') return { status: 'unavailable' };
  if (read.status === 'absent') return { status: 'not_found' };
  if (transport === 'direct' && read.session.transport !== 'direct') return { status: 'not_found' };
  let stamped: number | null;
  try {
    stamped = await stampSessionActivity(read.session);
  } catch {
    return { status: 'unavailable' };
  }
  if (stamped === null) return { status: 'not_found' };
  return { status: 'kept', lastActivityAt: stamped, hardExpiresAt: read.session.hardExpiresAt };
}

/**
 * `stopOwnDevTunnel` by (user, block): for App Assistant's runner stopping a direct preview it did
 * not open in this run. `unavailable` means nothing was closed and it may still be live: ask again.
 * `transport: 'direct'` closes only a direct session: a tunnel session is left alone and answered
 * `not_found`, as if there were none.
 */
export async function stopOwnDevTunnelForUserBlock(
  userId: number,
  blockId: string,
  { transport }: { transport?: 'direct' } = {}
): Promise<'stopped' | 'not_found' | 'unavailable'> {
  const read = await readOwnSessionForUserBlock(userId, blockId);
  if (read.status === 'error') return 'unavailable';
  if (read.status === 'absent') return 'not_found';
  if (transport === 'direct' && read.session.transport !== 'direct') return 'not_found';
  await teardownSession(read.session, 'stop');
  return 'stopped';
}

/**
 * App Assistant direct preview: record activity on `userId`'s direct session for `blockId` when
 * the page (re)mints its preview frame, the direct path's equivalent of the tunnel gate's
 * entry-document stamp. A tunnel session is left alone (its gate stamps it). Best-effort.
 */
export async function stampDirectPreviewActivity(userId: number, blockId: string): Promise<void> {
  try {
    const session = await getActiveDevTunnel(userId, blockId);
    if (session?.transport === 'direct') await stampSessionActivity(session);
  } catch {
    // best-effort: a lost stamp can only make the session idle out sooner
  }
}

export type OpenDirectPreviewParams = {
  userId: number;
  /** The RESOLVED block id (`authorizeDevTunnelStart`'s), never the raw input. */
  blockId: string;
  /** The Sandbox's current preview id, 32 lowercase hex. */
  previewId: string;
  declaredScopes?: string[];
  declaredAuth?: DevTunnelDeclaredAuth;
  declaredBuzzBudget?: number;
  /**
   * Counts this open as a start against the caller's limits, or refuses it. Called ONLY on the
   * branch that writes a new session: reusing a session, or answering `fresh`, is not a start.
   */
  claimStart: () => Promise<DevTunnelRefusal | null>;
  /** The session host for these fields (the mint), e.g. `mintPreviewSessionHost`. */
  mintHost: (fields: { previewId: string; userId: number; exp: number }) => string;
};

export type OpenDirectPreviewResult =
  | { kind: 'reused' | 'written'; session: DevTunnelSessionRecord }
  /** The id has had a session that has ended: nothing written. Rotate the id and ask again. */
  | { kind: 'fresh' }
  | { kind: 'refused'; refusal: DevTunnelRefusal };

/**
 * App Assistant direct preview: open (or reuse) the preview session for `previewId`, in exactly
 * one of three ways:
 *   1. an active direct session for (user, block) holds this preview id: reuse it, stamping its
 *      activity (one already idle-expired is torn down and answered as in 3);
 *   2. no such session and the id was never used: write a new session (the same record and the
 *      same writer as a tunnel start, `transport: "direct"`, with the id's `used` marker), after
 *      `claimStart` counts it;
 *   3. no such session but the id was used (its session ended): `fresh`, writing nothing.
 * A new session replaces whatever session the (user, block) pair had, as a tunnel start does.
 * Throws on a Redis error, and the caller answers "unavailable". Before the `used` marker is
 * written no session record is; after it, a failed write tears the session down and the id stays
 * used.
 */
export async function openDirectPreviewSession(
  params: OpenDirectPreviewParams
): Promise<OpenDirectPreviewResult> {
  const { userId, blockId, previewId } = params;
  const existing = await readOwnSessionForUserBlock(userId, blockId);
  if (existing.status === 'error') throw new Error('dev tunnel session could not be read');
  if (
    existing.status === 'ok' &&
    existing.session.transport === 'direct' &&
    existing.session.previewId === previewId &&
    isValidSessionHost(existing.session, sessionHostDomains())
  ) {
    // A reuse is activity, or the reaper could end the preview just reopened. One already past the
    // idle window has ended: torn down here, it gets the used id's answer below (`fresh`).
    if (isIdleExpired(existing.session, nowSec())) {
      await teardownSession(existing.session, 'reap-idle');
    } else {
      const stamped = await stampSessionActivity(existing.session);
      if (stamped !== null)
        return { kind: 'reused', session: { ...existing.session, lastActivityAt: stamped } };
      // Gone between the read and the stamp (a teardown, or the hard cap): it has ended.
    }
  }

  const used = await cluster('directUsed', () => redis.exists(directUsedKey(userId, previewId)));
  if (Number(used) > 0) return { kind: 'fresh' };

  const refusal = await params.claimStart();
  if (refusal) return { kind: 'refused', refusal };

  // A failure here throws with no session record written, so the id stays openable.
  await cluster('directUsed.mark', () =>
    redis.set(directUsedKey(userId, previewId), '1', { EX: DIRECT_USED_MARKER_SECONDS })
  );

  await stopDevTunnelForUserBlock(userId, blockId).catch(() => false);

  const sessionId = newBlockInstanceId();
  const created = nowSec();
  const hardExpiresAt = created + DEV_TUNNEL_HARD_SECONDS;
  const session: DevTunnelSessionRecord = {
    sessionId,
    userId,
    blockId,
    host: params.mintHost({ previewId, userId, exp: hardExpiresAt }),
    fingerprint: '',
    createdAt: created,
    hardExpiresAt,
    spendCapBuzz: DEV_TUNNEL_SESSION_BUZZ_CAP,
    ...declaredSessionFields(params),
    lastActivityAt: created,
    transport: 'direct',
    previewId,
  };
  await persistSession(session, null);
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({
      event: 'app-blocks.dev-tunnel.start',
      sessionId,
      userId,
      blockId,
      // The session host is the session's credential: logged only as a hash.
      hostHash: previewHostHash(session.host),
      transport: 'direct',
      expiresAt: hardExpiresAt,
    })
  );
  return { kind: 'written', session };
}

// ---------------------------------------------------------------------------
// sish authz callback support
// ---------------------------------------------------------------------------

/** Look up the credential the sish authz callback presents (by pubkey
 *  fingerprint). Returns null when absent/expired. The CALLER does the
 *  constant-time full-pubkey compare — this is only the index read. */
export async function lookupCredentialByFingerprint(
  fingerprint: string
): Promise<DevTunnelCredentialRecord | null> {
  const cred = await readJson<DevTunnelCredentialRecord>(credKey(fingerprint));
  if (!cred) return null;
  if (cred.hardExpiresAt <= nowSec()) return null;
  return cred;
}

/**
 * SINGLE-USE consume: delete the credential index after a successful sish authz
 * so a REPLAYED authz POST is denied (the next lookup misses → deny). The
 * tunnel⇆userId binding (host / session records) persists for the session; only
 * the pubkey→credential authz index is one-time. Best-effort (a failed delete
 * leaves the credential, which the hard-TTL still expires) — never throws.
 */
export async function consumeDevTunnelCredential(fingerprint: string): Promise<void> {
  await sysRedis.del(credKey(fingerprint)).catch(() => {});
}

// ---------------------------------------------------------------------------
// Spend-cap backstop
// ---------------------------------------------------------------------------

export type ReserveDevSessionBuzzResult = { allowed: boolean; total: number };

/**
 * Reserve `costBuzz` against a dev SESSION's cumulative ceiling. Atomic INCRBY;
 * if the reservation would exceed `capBuzz` it is rolled back (DECRBY) and denied
 * — the safe direction for an abuse backstop. Fails CLOSED (denied) on any Redis
 * error, never silently bypasses. This is a BACKSTOP over the block-token
 * DEV_BUZZ_BUDGET_CAP + the per-user daily cap; the author still spends only
 * their OWN Buzz.
 *
 * WIRED (P3): enforced at workflow-submit in `blocks.router.ts` — the submit path
 * resolves the caller's active tunnel via `getActiveDevTunnel(userId, blockId)` and
 * calls this with the session's `spendCapBuzz` (no dev-session id needs to ride the
 * JWT — the server re-derives it from (userId, blockId)). So this per-session
 * ceiling IS active for on-site dev-tunnel spend, stacking under the block-token
 * `DEV_BUZZ_BUDGET_CAP` (per call) + the per-user daily cap. The author still spends
 * only their OWN Buzz.
 */
export async function reserveDevSessionBuzz(
  sessionId: string,
  costBuzz: number,
  capBuzz: number = DEV_TUNNEL_SESSION_BUZZ_CAP
): Promise<ReserveDevSessionBuzzResult> {
  const cost = Math.max(0, Math.ceil(costBuzz));
  const key = spendKey(sessionId);
  try {
    const total = await sysRedis.incrBy(key, cost);
    if (total <= cost) {
      // first write in this window — arm the TTL so it self-expires with the tunnel
      await sysRedis.expire(key, DEV_TUNNEL_HARD_SECONDS);
    }
    if (total > capBuzz) {
      await sysRedis.decrBy(key, cost).catch(() => {});
      return { allowed: false, total: total - cost };
    }
    return { allowed: true, total };
  } catch {
    // Fail closed — a Redis incident must never silently uncap dev spend.
    return { allowed: false, total: capBuzz };
  }
}

/**
 * Refund a previously-reserved dev-session `costBuzz` (best-effort DECRBY). Used
 * by the submit path when the workflow submit throws AFTER a successful
 * reservation, mirroring the per-user daily cap's refund-on-throw so a failed
 * submit doesn't permanently burn the session ceiling. Best-effort: a lost
 * refund only OVER-counts (a STRICTER backstop) and never throws into the caller.
 */
export async function refundDevSessionBuzz(sessionId: string, costBuzz: number): Promise<void> {
  const cost = Math.max(0, Math.ceil(costBuzz));
  if (cost === 0) return;
  await sysRedis.decrBy(spendKey(sessionId), cost).catch(() => {
    /* best-effort — a lost refund over-counts (stricter cap) */
  });
}

/**
 * Top up a dev session's spend counter by an overage the orchestrator billed
 * ABOVE what was reserved. A plain INCRBY with NO deny path — the exact mirror
 * of `chargeAppSpendOverage`, and deliberately not `reserveDevSessionBuzz`:
 * money that has already moved is an accounting fact, not a request to approve,
 * and rolling it back on a cap breach would leave the counter UNDER-reading real
 * spend — the one direction a backstop must never drift.
 *
 * 🔴 There are THREE reservations on a step submit (per-user daily, per-app
 * aggregate, dev session), and the divergence correction originally touched only
 * the first two while its own comment claimed "both". A divergent submit inside
 * a dev tunnel left this counter short by the overage.
 *
 * Best-effort and total: never throws into an already-billed submit.
 */
export async function chargeDevSessionOverage(sessionId: string, costBuzz: number): Promise<void> {
  const cost = Math.max(0, Math.ceil(costBuzz));
  if (cost === 0) return;
  await sysRedis.incrBy(spendKey(sessionId), cost).catch(() => {
    /* best-effort — a lost correction under-counts by the overage only */
  });
}

// ---------------------------------------------------------------------------
// Reaper (server-authoritative — NOT CLI-dependent)
// ---------------------------------------------------------------------------

/** A session read that distinguishes a genuine ABSENCE (reap) from a
 *  transient read ERROR (skip) — `readJson` collapses both to null, which would
 *  let a Redis blip reap a LIVE route. Also read by `keepAliveDevTunnel`, which
 *  must not answer "no such tunnel" to a blip. */
type ReaperRead =
  | { status: 'ok'; session: DevTunnelSessionRecord }
  | { status: 'absent' }
  | { status: 'error' };

async function readSessionForReap(sessionId: string): Promise<ReaperRead> {
  let raw: string | null;
  try {
    raw = await withSysReadDeadline(sysRedis.get(sessionKey(sessionId)));
  } catch {
    return { status: 'error' };
  }
  if (raw == null) return { status: 'absent' };
  if (typeof raw !== 'string') return { status: 'error' };
  try {
    return { status: 'ok', session: JSON.parse(raw) as DevTunnelSessionRecord };
  } catch {
    // Corrupt JSON — ambiguous, don't reap on it.
    return { status: 'error' };
  }
}

/** Prefer the apiserver's clock (the LIST response `Date` header) over the pod's
 *  local clock for the min-age / idle windows, so a skewed pod can't over- or
 *  under-reap. Falls back to the local clock when the header is unavailable. */
function apiServerNowSec(res: Response): number {
  try {
    const d = (res as { headers?: { get?: (k: string) => string | null } }).headers?.get?.('date');
    if (typeof d === 'string' && d) {
      const t = Date.parse(d);
      if (Number.isFinite(t)) return Math.floor(t / 1000);
    }
  } catch {
    /* fall through */
  }
  return nowSec();
}

/** True iff the session has been idle longer than DEV_TUNNEL_IDLE_SECONDS.
 *  Falls back to `createdAt` when `lastActivityAt` is absent (never-visited). */
function isIdleExpired(session: DevTunnelSessionRecord, now: number): boolean {
  const activity =
    typeof session.lastActivityAt === 'number' ? session.lastActivityAt : session.createdAt;
  return now - activity > DEV_TUNNEL_IDLE_SECONDS;
}

export type DirectSweepResult = { swept: number; reaped: number; skipped: number };

/** Direct sessions the sweep reads and tears down at once. */
const DIRECT_SWEEP_CONCURRENCY = 5;

/**
 * App Assistant direct preview: the reaper's sweep of the direct-session set. For each member:
 *   - its record could not be read: skipped, the member kept (a Redis blip never reaps);
 *   - its record is absent (expired): the member is removed. No revoke is needed, since the
 *     session host expired with it, and a member is only ever added after its record is written,
 *     so an absent record is never one mid-write;
 *   - hard- or idle-expired (the route sweep's own predicate): torn down, which revokes it.
 * Never throws.
 */
export async function sweepDirectSessions(now: number = nowSec()): Promise<DirectSweepResult> {
  const out: DirectSweepResult = { swept: 0, reaped: 0, skipped: 0 };
  let members: unknown;
  try {
    members = await cluster('sweepDirect', () => redis.sMembers(directSessionsKey));
  } catch {
    return out;
  }
  if (!Array.isArray(members)) return out;
  const sweepOne = async (sessionId: string) => {
    out.swept += 1;
    const read = await readSessionForReap(sessionId);
    if (read.status === 'error') {
      out.skipped += 1;
      return;
    }
    if (read.status === 'absent') {
      try {
        await cluster('dropDirect', () => redis.sRem(directSessionsKey, sessionId));
      } catch {}
      return;
    }
    const session = read.session;
    const hardExpired = session.hardExpiresAt <= now;
    if (hardExpired || isIdleExpired(session, now)) {
      await teardownSession(session, hardExpired ? 'reap-maxttl' : 'reap-idle').catch(
        () => undefined
      );
      out.reaped += 1;
    }
  };
  // A teardown can wait on its inline revoke (up to its send timeout), so several run at once.
  // Each task swallows its own errors: `limitConcurrency` rejects on the first throw.
  await limitConcurrency(
    members
      .filter((m): m is string => typeof m === 'string')
      .map((sessionId) => () => sweepOne(sessionId).catch(() => undefined)),
    DIRECT_SWEEP_CONCURRENCY
  );
  if (out.reaped > 0 || out.skipped > 0)
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ event: 'app-blocks.dev-tunnel.direct-sweep', ...out }));
  return out;
}

/**
 * Discriminated result of one reaper sweep — matches the sibling reaper-schedule
 * contract (civitai #2928) BYTE-FOR-BYTE so its `reap-dev-tunnels` job + the
 * `dev_tunnel_reaper_runs_total{result}` metric compile + work unchanged against
 * this (superset) reaper. `listOk:false` (with the HTTP `status`) is the
 * SILENT-FAILURE fix: a non-2xx / unreachable LIST is surfaced DISTINCTLY instead
 * of masquerading as a healthy empty sweep (which would let the job record `ok`
 * on a permanent no-op). Do NOT return a bare `{swept,reaped}` — the job hard-reads
 * `result.listOk` (undefined ⇒ every healthy run mis-records `list_failed`).
 */
export type ReapResult = {
  swept: number;
  reaped: number;
  /** Sessions intentionally left this sweep (young/absent-guarded, or their
   *  session read errored) — retried next tick. */
  skipped: number;
  /** false ⇒ a label-scoped LIST failed (non-2xx, OR the call THREW: TLS-verify
   *  reject / DNS / connection-refused / timeout / missing SA token); the sweep
   *  did nothing and could not reclaim routes. */
  listOk: boolean;
  /** When listOk is false: the HTTP status of a non-2xx LIST, or the sentinel `0`
   *  when the LIST call THREW (API server unreachable — no HTTP status exists). */
  status?: number;
};

/** Sentinel `status` for a LIST that threw (API unreachable — no real HTTP
 *  status). Distinguishes "couldn't reach the apiserver" from a genuine non-2xx.
 *  Matches #2928's constant of the same name + value. */
const LIST_UNREACHABLE_STATUS = 0;

/**
 * Sweep the ephemeral dev-tunnel routes and tear down any whose backing session
 * is HARD-expired (8h max-TTL), IDLE-expired (no browser activity for
 * DEV_TUNNEL_IDLE_SECONDS — F3), or genuinely GONE from Redis. Bounded by the
 * number of live routes (label-scoped LIST). Server-authoritative: even if the
 * CLI crashes without calling stopDevTunnel, this sweep + the hard-TTL Redis
 * expiry reclaim the route. Driven by the `reap-dev-tunnels` periodic job (#2928).
 *
 * Hardening (preserved + extended — this is the SUPERSET of #2928's reaper,
 * returning #2928's EXACT {@link ReapResult} contract):
 *   - CONTRACT (non-regressing): an errored or unreachable LIST is
 *     `{listOk:false, status}`, NEVER a silent `{swept:0,reaped:0}` that the
 *     `reap-dev-tunnels` job would mis-record as a healthy `ok` run.
 *   - BOTH KINDS (F1-2): discover ingressroutes AND middlewares, then reap over the
 *     UNION of session ids. buildDevTunnelApplyScript applies the Middleware BEFORE
 *     the IngressRoute under `set -e`, so a failed IngressRoute apply can leave an
 *     orphan Middleware (session-labelled) while the mint aborts. LISTing routes
 *     only would never discover it → an unbounded (inert) leak. deleteDevTunnelRoute
 *     already deletes both kinds, so a middleware-only orphan gets fully cleaned.
 *   - read-error skip: a transient Redis read error SKIPS the session (counted in
 *     `skipped`) — reap only on a CONFIRMED absent/expired/idle record, never a blip.
 *   - min-age guard: an absent-record session whose EARLIEST discovered object is
 *     younger than DEV_TUNNEL_REAP_MIN_AGE_SECONDS — OR whose age can't be
 *     determined (mirrors #2928) — is SKIPPED (counted), not reaped: it may be
 *     mid-mint (render precedes persist).
 *   - apiserver-clock: the min-age + idle windows use the LIST response Date header.
 */
export async function reapExpiredDevTunnels(): Promise<ReapResult> {
  // App Assistant direct preview: its sessions have no route, so the route LIST below never finds
  // them. Swept FIRST, from Redis alone, so a Kubernetes API outage (the early returns below) does not
  // also stop direct sessions idling out; then the revoke retry queue is drained.
  await sweepDirectSessions();
  const drained = await drainPreviewRevokeQueue();
  if (drained.sent + drained.dropped + drained.retrying > 0)
    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({ event: 'app-blocks.dev-tunnel.preview-revoke-drain', ...drained })
    );

  const ns = env.APPS_DEV_TUNNEL_ROUTE_NAMESPACE;
  const selector = encodeURIComponent(`${DEV_TUNNEL_LABEL}=true`);
  const listPaths = [
    `/apis/traefik.io/v1alpha1/namespaces/${ns}/ingressroutes?labelSelector=${selector}`,
    `/apis/traefik.io/v1alpha1/namespaces/${ns}/middlewares?labelSelector=${selector}`,
  ];

  // Resolve the in-pod target once. A getDp1Target throw (missing SA token / not
  // in-cluster) is "can't reach the apiserver" — surface as listOk:false with the
  // unreachable sentinel, NOT a propagated exception (which the job would
  // mis-attribute to `error` rather than `list_failed`).
  let target: Awaited<ReturnType<typeof getDp1Target>>;
  try {
    target = await getDp1Target();
  } catch {
    return { swept: 0, reaped: 0, skipped: 0, listOk: false, status: LIST_UNREACHABLE_STATUS };
  }

  // Discover sessions across BOTH kinds. Map sessionId → EARLIEST discovered
  // object creationTimestamp (seconds), used by the min-age guard (a session with
  // even one old object is not mid-mint; a freshly-created pair stays young).
  const discovered = new Map<string, number | undefined>();
  let apiNow = nowSec();
  for (const listPath of listPaths) {
    let listRes: Response;
    try {
      listRes = await k8sFetch(target, listPath, { method: 'GET' });
    } catch {
      // Couldn't even REACH the apiserver for this LIST — list_failed (unreachable),
      // never a silent empty sweep.
      return { swept: 0, reaped: 0, skipped: 0, listOk: false, status: LIST_UNREACHABLE_STATUS };
    }
    // A non-2xx LIST is a FAILURE (RBAC/ns/5xx), NOT an empty cluster — surface it
    // distinctly so the job records `list_failed` instead of a healthy `ok` no-op.
    if (!listRes.ok) {
      return { swept: 0, reaped: 0, skipped: 0, listOk: false, status: listRes.status };
    }
    apiNow = apiServerNowSec(listRes);
    const list = await unwrap<{
      items?: Array<{ metadata?: { labels?: Record<string, string>; creationTimestamp?: string } }>;
    }>(listRes);
    for (const it of list?.items ?? []) {
      const sessionId = it?.metadata?.labels?.[DEV_TUNNEL_SESSION_LABEL];
      if (!sessionId) continue;
      const parsed = Date.parse(it?.metadata?.creationTimestamp ?? '');
      const createdSec = Number.isFinite(parsed) ? Math.floor(parsed / 1000) : undefined;
      if (!discovered.has(sessionId)) {
        discovered.set(sessionId, createdSec);
      } else {
        const prev = discovered.get(sessionId);
        if (createdSec != null && (prev == null || createdSec < prev)) {
          discovered.set(sessionId, createdSec);
        }
      }
    }
  }

  let reaped = 0;
  let skipped = 0;
  for (const [sessionId, createdSec] of discovered) {
    const read = await readSessionForReap(sessionId);

    // read-error skip: a Redis blip must never reap a LIVE session.
    if (read.status === 'error') {
      skipped += 1;
      continue;
    }

    if (read.status === 'absent') {
      // min-age guard: a just-created object (or one whose age can't be
      // determined — createdSec undefined) may be mid-mint → skip, never reap.
      if (createdSec == null || apiNow - createdSec < DEV_TUNNEL_REAP_MIN_AGE_SECONDS) {
        skipped += 1;
        continue;
      }
      // Orphan (record genuinely gone, object old enough) — delete BOTH kinds.
      await deleteDevTunnelRoute(sessionId).catch(() => {});
      recordDevTunnelTeardown('reap-maxttl');
      reaped += 1;
      continue;
    }

    // status === 'ok': reap on hard-TTL OR idle expiry. A healthy non-expired
    // session is neither reaped nor `skipped` — it's a live route intentionally
    // kept (matches #2928: skipped counts read-error + guarded-absent only).
    const session = read.session;
    const hardExpired = session.hardExpiresAt <= apiNow;
    const idleExpired = isIdleExpired(session, apiNow);
    if (hardExpired || idleExpired) {
      await teardownSession(session, hardExpired ? 'reap-maxttl' : 'reap-idle').catch(() => {});
      reaped += 1;
    }
  }
  return { swept: discovered.size, reaped, skipped, listOk: true };
}

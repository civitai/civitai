/**
 * Entrypoint of the registry adapter for Civitai apps: a process of its own, separate from the
 * web tier, serving the registry source protocol over both of its bindings, HTTP/SSE and gRPC,
 * from one adapter. Built with `pnpm run build:registry-adapter` and run as
 * `node dist/registry-adapter.js`.
 *
 * Environment: the app's server env (database read client, Redis, and the App Blocks datastore
 * connection for the shared-document feed), plus
 *   REGISTRY_ADAPTER_PORT          HTTP/SSE listen port (default 7130)
 *   REGISTRY_ADAPTER_GRPC_PORT     gRPC listen port (default 7131; see `grpc.ts` for why it is
 *                                  a port of its own)
 *   REGISTRY_ADAPTER_POLL_SECONDS  how often a subscription re-reads the catalog
 *   KEEP_ALIVE_TIMEOUT             the HTTP/SSE server's idle keep-alive timeout in ms (default
 *                                  100000, above a fronting proxy's 90 s; `serve.ts`)
 *   NEXT_PUBLIC_BASE_URL           the site origin the runtime record links to
 *   REGISTRY_ADAPTER_APP_SEARCH_URL
 *                                  the public app search endpoint; when set (an https: URL), the
 *                                  app search service entity is published on the `service`
 *                                  stream. Unset or empty publishes none; any other value refuses
 *                                  to start (`parseAppSearchUrl` in `entities.ts`)
 *   REGISTRY_ADAPTER_APP_DATA_URL  the public app data API endpoint (app-data-go's `/v1`, e.g.
 *                                  https://apps.civitai.com/data/v1); when set (an https: URL),
 *                                  the app data service entity is published on the `service`
 *                                  stream. Unset or empty publishes none; any other value refuses
 *                                  to start (`parseAppDataUrl` in `entities.ts`)
 *   REGISTRY_ADAPTER_RESOURCE_URL  this source's public URL, its OAuth resource identifier; when
 *                                  set (with AUTH_JWT_ISSUER, the issuer whose tokens it
 *                                  accepts), protected resource metadata is served and named by
 *                                  every auth error (`auth.ts`). It is also the audience a hub
 *                                  access token must name; unset, no hub access token is accepted
 *   AUTH_JWT_ISSUER, AUTH_JWKS_URI the auth hub's issuer (default https://auth.civitai.com) and
 *                                  signing keys (default {issuer}/.well-known/jwks.json), for its
 *                                  exchanged access tokens (`auth.jwt.ts`)
 *   REGISTRY_ADAPTER_SERVICE_CLIENTS
 *                                  OAuth client ids (comma- or space-separated) whose service
 *                                  tokens (a client as itself, no user) are accepted, each
 *                                  reading every rating with no region hold (`audience.ts`).
 *                                  Unset or empty (the default): none, and every service token
 *                                  is invalid_token
 *   REGISTRY_ADAPTER_MAX_SUBSCRIPTIONS, REGISTRY_ADAPTER_MAX_SUBSCRIPTIONS_PER_TOKEN,
 *   REGISTRY_ADAPTER_MAX_SUBSCRIPTIONS_PER_ADDRESS
 *                                  caps on open subscriptions, over both bindings (`limits.ts`)
 *   REGION_RESTRICTION_CONFIG, REGION_BLOCK_CONFIG
 *                                  the site's own region lists; both are held to SFW content
 *                                  here (`request-origin.ts`), and logged at startup. Unlike the
 *                                  site, a request with no region (no country header) is held
 *                                  to SFW as well
 *   REGISTRY_ADAPTER_PRIVATE_RELAYS
 *                                  the relays (the OAuth client ids they exchange tokens as, a
 *                                  token's `act.sub`; comma- or space-separated) whose users'
 *                                  tokens may read authorized PRIVATE document streams
 *                                  (`private-feed.ts`). Unset or empty, the default: no private
 *                                  stream exists, and every document stream is public. Set, each
 *                                  private stream's time to live by step is served on /metrics
 *                                  (REGISTRY_ADAPTER_METRICS_PORT), and a slow one logs its steps
 *                                  (`private-feed-timing.ts`)
 *   REGISTRY_ADAPTER_LISTING_RELAYS
 *                                  the relays (OAuth client ids, a token's `act.sub`; comma- or
 *                                  space-separated) whose subscriptions may read the `store-listing@v1`
 *                                  stream (`listing-stream.ts`). Unset or empty, the default: the
 *                                  schema is not served, and the catalog read is unchanged
 *   REGISTRY_ADAPTER_SHARED_LEVEL_CLIENTS
 *                                  the OAuth client ids (comma- or space-separated) whose SERVICE
 *                                  tokens may read the shared-collection LEVEL STREAMS, by naming
 *                                  a level in a subscription's `meta` (`level-feed.ts`). Each must
 *                                  also be on REGISTRY_ADAPTER_SERVICE_CLIENTS. Unset or empty, the
 *                                  default: no level stream exists, and every subscription is
 *                                  routed as before. The level-stream fill gauges are then served
 *                                  on /metrics (REGISTRY_ADAPTER_METRICS_PORT)
 *   REGISTRY_ADAPTER_LEVEL_STREAM_MAX_RECORDS
 *                                  a level stream's record bound, an integer above 2000 (default
 *                                  2500); past it a stream holds its newest documents by key
 *   REGISTRY_ADAPTER_VIEWER_STREAMS
 *                                  "1" (with REGISTRY_ADAPTER_PRIVATE_RELAYS) serves the
 *                                  shared-collection PER-VIEWER streams to the private relays'
 *                                  users (`viewer-feed.ts`): each viewer's own documents of a
 *                                  shared collection and their level mask. Unset (the default):
 *                                  off, and a per-viewer URN is not served
 *   REGISTRY_ADAPTER_VIEWER_STREAM_MAX_RECORDS
 *                                  a per-viewer stream's record bound, an integer above 10000
 *                                  (default 20000); past it the stream ends `too_large`. Read
 *                                  only while per-viewer streams are on
 *   REGISTRY_ADAPTER_TRUST_META    "1" to judge the region from a request's `meta` as well as its
 *                                  headers; set only once the gateway sets those keys itself
 *                                  (`request-origin.ts`)
 *   REGISTRY_ADAPTER_POLICY_URL    the content-policy service (apps/content-policy-go); when set,
 *                                  each subscription's decision is compared with the service's in
 *                                  SHADOW mode, never changed (`policy-shadow.ts`), and `/metrics`
 *                                  is served on REGISTRY_ADAPTER_METRICS_PORT (default 7132).
 *                                  REGISTRY_ADAPTER_POLICY_TIMEOUT_MS bounds one comparison
 *                                  (default 250). Unset: no comparison and no metrics port
 *   REGISTRY_ADAPTER_SIGNING_KEY   a base64url 32-byte Ed25519 seed; when set, the `service`
 *                                  stream's entities are signed (`signing.ts`) and the keys are
 *                                  served at /.well-known/jwks.json, named by the protected
 *                                  resource metadata when that is served. Unset: nothing is signed.
 *                                  A malformed key, or a seq store that cannot be reached, sends
 *                                  entities unsigned and is logged; it never stops the adapter
 *   REGISTRY_ADAPTER_REGISTRANTS   JSON `{ "<clientId>": { "urnPrefixes": [...], "endpointHosts": [...] } }`:
 *                                  the clients that may register their own service entities over
 *                                  the registration API on the HTTP port (`registrations.ts`), with
 *                                  a hub service token for this source carrying the
 *                                  ServiceRegistrant role. Separate from the service clients that
 *                                  may read. Registrations are kept on the system Redis. Unset: off,
 *                                  and every /registrations path answers 404; invalid: off too,
 *                                  logged, never fatal
 *   REGISTRY_ADAPTER_REGISTRATION_URL
 *                                  the registration API's public endpoint (an https: URL, e.g.
 *                                  {origin}/registrations/v1); when set, with registration on, the
 *                                  registration service entity is published on the `service`
 *                                  stream. Leave it unset until a public route to the API exists.
 *                                  Any other value refuses to start (`parseRegistrationUrl`)
 *   REGISTRY_ADAPTER_POLICY_ENFORCE "1" (with REGISTRY_ADAPTER_POLICY_URL): a signed-in user's
 *                                  subscription streams the service's audience instead, waiting
 *                                  at most the timeout above, and this source's own on any
 *                                  failure; anonymous and service principals stay local
 *                                  (`policy-enforce.ts`). Unset (the default): off
 *
 * Auth (the registry's auth extension, `auth.ts`): no token is anonymous; a civitai OAuth access
 * token is verified as every `/api/v1` route verifies it, and an access token the auth hub issued
 * for this source (a relay's token exchange) against the hub's keys (`auth.live.ts`). Each
 * document, app and app-release stream is narrowed to the apps whose rating its token's user may
 * read (`audience.ts`; none of the mature ones from a region the site restricts to SFW, or from a
 * request with no region), each entity still tagged with its rating, and so is the schema
 * stream's set of collection schemas (the fixed entity schemas go to everyone); the `service`
 * stream is the same for everyone.
 */
import { readCatalog, readDocStreamApps } from '~/server/registry-adapter/catalog-source';
import {
  liveCatalogReadDeps,
  liveDocStreamReadDeps,
} from '~/server/registry-adapter/catalog-source.live';
import { createPollingAdapter, sharedRead } from '~/server/registry-adapter/cursor';
import { abortableSleep } from '~/utils/errorHandling';
import { createDocFeed } from '~/server/registry-adapter/doc-feed';
import { createGrpcServer, listenGrpc } from '~/server/registry-adapter/grpc';
import { liveLevelDocSource, liveSharedDocSource } from '~/server/registry-adapter/doc-source.live';
import { composeAdapter, docStreamResolvers } from '~/server/registry-adapter/doc-streams';
import { createReadHookedMetrics } from '~/server/registry-adapter/read-hooked';
import {
  createLevelFeed,
  createLevelStreamFill,
  createLevelStreamMetrics,
  parseLevelStreamConfig,
} from '~/server/registry-adapter/level-feed';
import {
  PRIVATE_STATE_RETENTION_SECONDS,
  createPrivateDocFeed,
  parsePrivateRelays,
} from '~/server/registry-adapter/private-feed';
import {
  liveDecideCollectionRead,
  liveInstanceRevoked,
  livePrivateDocSource,
  liveRunGateReadable,
  liveViewerDocSource,
} from '~/server/registry-adapter/private-feed.live';
import {
  createPrivateFeedTimingMetrics,
  privateFeedTiming,
} from '~/server/registry-adapter/private-feed-timing';
import {
  createViewerFeed,
  parseViewerStreamMaxRecords,
  viewerStreamsOn,
} from '~/server/registry-adapter/viewer-feed';
import { STATES_KEPT_PER_STREAM } from '~/server/registry-adapter/cursor';
import { isSharedDocLevelsOn } from '~/server/services/apps/doc-levels';
import {
  APP_DATA_URN,
  APP_SEARCH_URN,
  BLOCK_TOKEN_EXCHANGE_URN,
  REGISTRATION_URN,
  buildEntitiesPerRead,
  parseRegistrationUrl,
  entityOptionsFromEnv,
  servedSchemas,
} from '~/server/registry-adapter/entities';
import {
  createListingStreamMetrics,
  gateListings,
  parseListingRelays,
  reportSubListingsCapped,
} from '~/server/registry-adapter/listing-stream';
import { MAX_STREAM_SUB_LISTINGS } from '~/server/registry-adapter/catalog-media';
import { Registry } from 'prom-client';
import type { ResourceConfig } from '~/server/registry-adapter/auth';
import {
  createCivitaiTokenVerifier,
  parseServiceClients,
} from '~/server/registry-adapter/auth.live';
import {
  createSubscriptionLimiter,
  subscriptionLimitsFromEnv,
} from '~/server/registry-adapter/limits';
import {
  createNeverServedMetrics,
  reportNeverServed,
} from '~/server/registry-adapter/never-served';
import { startPolicy } from '~/server/registry-adapter/policy-enforce';
import { DEFAULT_METRICS_PORT, createMetricsServer } from '~/server/registry-adapter/policy-shadow';
import { createRegistryServer, keepAliveTimeoutFromEnv } from '~/server/registry-adapter/serve';
import { describeRegionConfig } from '~/server/registry-adapter/request-origin';
import { createRedisSnapshotStore } from '~/server/registry-adapter/snapshot-store.redis';
import {
  createEntitySigner,
  parseSigningConfig,
  signingPublication,
} from '~/server/registry-adapter/signing';
import { createRedisSigningSeqStore } from '~/server/registry-adapter/signing-seq.redis';
import { REGISTRY_NAMESPACE } from '~/server/registry-adapter/urn';
import {
  createRegistrationRoutes,
  createRegistrations,
  isReservedUrn,
  parseRegistrants,
} from '~/server/registry-adapter/registrations';
import { createRedisRegistrationStore } from '~/server/registry-adapter/registrations.redis';
import { DEFAULT_HUB_ISSUER, createRegistrantVerifier } from '~/server/registry-adapter/auth.jwt';
import { resourceMetadataUrl } from '~/server/registry-adapter/auth';

function positiveNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

function main() {
  const port = positiveNumber('REGISTRY_ADAPTER_PORT', 7130);
  const grpcPort = positiveNumber('REGISTRY_ADAPTER_GRPC_PORT', 7131);
  const pollMs = positiveNumber('REGISTRY_ADAPTER_POLL_SECONDS', 60) * 1000;
  const onError = (err: unknown) => console.error('registry-adapter:', err);
  const entityOptions = entityOptionsFromEnv(process.env);
  const { appSearchUrl, appDataUrl, blockTokenExchangeUrl } = entityOptions;
  console.log(
    appSearchUrl
      ? `registry-adapter: service ${APP_SEARCH_URN} at ${appSearchUrl}`
      : 'registry-adapter: app search not published (REGISTRY_ADAPTER_APP_SEARCH_URL unset)'
  );
  console.log(
    appDataUrl
      ? `registry-adapter: service ${APP_DATA_URN} at ${appDataUrl}`
      : 'registry-adapter: app data not published (REGISTRY_ADAPTER_APP_DATA_URL unset)'
  );
  const resourceUrl = process.env.REGISTRY_ADAPTER_RESOURCE_URL;
  const issuer = process.env.AUTH_JWT_ISSUER;
  // An unusable issuer skips the entity instead of refusing to start (unlike the *_URL vars); unset
  // publishes nothing even though the verifier defaults the issuer.
  console.log(
    blockTokenExchangeUrl
      ? `registry-adapter: service ${BLOCK_TOKEN_EXCHANGE_URN} at ${blockTokenExchangeUrl}`
      : 'registry-adapter: block token exchange not published (AUTH_JWT_ISSUER unset or not an https: URL)'
  );
  const resource: ResourceConfig | undefined =
    resourceUrl && issuer
      ? { resource: resourceUrl, issuers: [issuer.replace(/\/+$/, '')] }
      : undefined;
  // Signing never stops the adapter: an unset or malformed key signs nothing (`signing.ts`).
  const signingConfig = parseSigningConfig(process.env);
  for (const line of signingConfig.warnings) console.warn('registry-adapter: WARNING:', line);
  const signingKey = signingConfig.key;
  const signing = signingKey ? signingPublication(signingKey) : undefined;
  console.log(
    signingKey
      ? `registry-adapter: signing ON, key ${signingKey.kid}`
      : 'registry-adapter: signing off (no usable REGISTRY_ADAPTER_SIGNING_KEY)'
  );
  const signer = signingKey
    ? createEntitySigner({
        key: signingKey,
        store: createRedisSigningSeqStore(),
        log: (line) => console.warn('registry-adapter: WARNING:', line),
      })
    : undefined;
  // The region lists in force, so a missing configuration shows in the log; never fatal.
  const regions = describeRegionConfig();
  for (const line of regions.info) console.log('registry-adapter:', line);
  for (const line of regions.warn) console.warn('registry-adapter: WARNING:', line);
  // One limiter for both bindings, so its total counts every open stream of the process.
  const limiter = createSubscriptionLimiter(subscriptionLimitsFromEnv(process.env));
  // /metrics is served only while the content-policy shadow is on (below), and carries only the
  // shadow counter, so the open-subscription count is a log line: checked every minute, logged when
  // it changed.
  let loggedOpen = -1;
  setInterval(() => {
    const open = limiter.open();
    if (open === loggedOpen) return;
    loggedOpen = open;
    console.log(`registry-adapter: open subscriptions: ${open}`);
  }, 60_000).unref();
  const serviceClients = parseServiceClients(process.env.REGISTRY_ADAPTER_SERVICE_CLIENTS);
  console.log(
    serviceClients.size === 0
      ? 'registry-adapter: service clients: none (REGISTRY_ADAPTER_SERVICE_CLIENTS unset)'
      : `registry-adapter: service clients: ${[...serviceClients].join(', ')}`
  );
  const verifyToken = createCivitaiTokenVerifier({
    resource: resourceUrl,
    issuer,
    jwksUri: process.env.AUTH_JWKS_URI,
    serviceClients,
  });
  if (!resourceUrl) {
    console.warn(
      'registry-adapter: WARNING: REGISTRY_ADAPTER_RESOURCE_URL is unset; no hub access token is accepted'
    );
  }
  const onRegion = (line: string) => console.log('registry-adapter:', line);
  // Shadow mode: off unless REGISTRY_ADAPTER_POLICY_URL is set; it never changes a decision.
  // Enforcement: off unless REGISTRY_ADAPTER_POLICY_ENFORCE=1 as well. A misconfiguration of
  // either never stops the adapter (`startPolicy`).
  const {
    shadow: policyShadow,
    enforce: policyEnforce,
    registry: policyRegistry,
  } = startPolicy(process.env);
  const auth = {
    verifyToken,
    resource,
    limiter,
    onRegion,
    policyShadow,
    policyEnforce,
  };

  const listingRelays = parseListingRelays(process.env.REGISTRY_ADAPTER_LISTING_RELAYS);
  const listings = listingRelays.size > 0;
  console.log(
    listings
      ? `registry-adapter: listing stream ON for relays: ${[...listingRelays].join(', ')}`
      : 'registry-adapter: listing stream off (REGISTRY_ADAPTER_LISTING_RELAYS unset)'
  );
  const served = servedSchemas({ listings });
  // The listing stream's cap counter, the level streams' fill gauges and the private streams' step
  // timings, on the policy shadow's /metrics when it is on, else on one /metrics of their own
  // (REGISTRY_ADAPTER_METRICS_PORT), only while any of them is on.
  const metricsRegistry = policyRegistry ?? new Registry();
  // Requests answered `end` before the caps and the token: counted on /metrics whenever it is
  // served, and logged at most once a minute per binding (`never-served.ts`).
  const onNeverServed = reportNeverServed({
    counter: createNeverServedMetrics(metricsRegistry).neverServed,
    log: (line) => console.log('registry-adapter:', line),
  });
  // Streams ended `read_hooked` (`read-hooked.ts`), per feed: on the same /metrics, served once any
  // feed that can end one is on.
  const { onReadHooked } = createReadHookedMetrics(metricsRegistry);
  let metricsServed = !!policyRegistry;
  const serveMetrics = (what: string) => {
    if (metricsServed) return;
    metricsServed = true;
    const metricsPort = Number(process.env.REGISTRY_ADAPTER_METRICS_PORT) || DEFAULT_METRICS_PORT;
    createMetricsServer(metricsRegistry)
      .on('error', (err: NodeJS.ErrnoException) =>
        console.warn(
          `registry-adapter: WARNING: ${what} /metrics not served on :${metricsPort} (${
            err.code ?? err.message
          })`
        )
      )
      .listen(metricsPort, () =>
        console.log(`registry-adapter: ${what} /metrics on :${metricsPort}`)
      );
  };
  let onSubListingsCapped: ((listingId: string, omitted: number) => void) | undefined;
  if (listings) {
    const { dropped } = createListingStreamMetrics(metricsRegistry);
    serveMetrics('listing stream');
    onSubListingsCapped = reportSubListingsCapped(
      dropped,
      (line) => console.warn(line),
      MAX_STREAM_SUB_LISTINGS
    );
  }
  const deps = liveCatalogReadDeps({ listings, onSubListingsCapped });
  // Every subscription polls; they share one catalog read per half poll interval.
  const readApps = sharedRead(() => readCatalog(deps, { listings, onError }), pollMs / 2);
  // The private, per-viewer and level streams read every approved app, not the public catalog
  // (see readDocStreamApps).
  const docStreamDeps = liveDocStreamReadDeps();
  const readDocApps = sharedRead(() => readDocStreamApps(docStreamDeps), pollMs / 2);
  const resolvers = docStreamResolvers({
    readCatalogApps: readApps,
    readDocStreamApps: readDocApps,
    docLevelsOn: isSharedDocLevelsOn,
  });
  // Service self-registration (`registrations.ts`): off unless REGISTRY_ADAPTER_REGISTRANTS lists
  // a client. A malformed list is off as well, and logged; it never stops the adapter.
  const { registrants, warning: registrantsWarning } = parseRegistrants(
    process.env.REGISTRY_ADAPTER_REGISTRANTS
  );
  if (registrantsWarning) console.warn('registry-adapter: WARNING:', registrantsWarning);
  const registrations = registrants
    ? createRegistrations({
        store: createRedisRegistrationStore(),
        registrants,
        log: (line) => console.warn('registry-adapter:', line),
      })
    : undefined;
  // Expired registrations are collected on every read of them, and on this timer while nobody reads.
  if (registrations) {
    setInterval(() => {
      registrations.sweep().catch(onError);
    }, pollMs).unref();
  }
  const registrationUrl = registrants
    ? parseRegistrationUrl(process.env.REGISTRY_ADAPTER_REGISTRATION_URL)
    : undefined;
  console.log(
    registrants
      ? `registry-adapter: service registration ON for clients: ${[...registrants.keys()].join(
          ', '
        )}${registrationUrl ? `; ${REGISTRATION_URN} at ${registrationUrl}` : ''}`
      : 'registry-adapter: service registration off (REGISTRY_ADAPTER_REGISTRANTS unset or invalid)'
  );
  const store = createRedisSnapshotStore();
  const polling = createPollingAdapter({
    namespace: REGISTRY_NAMESPACE,
    serves: served,
    read: buildEntitiesPerRead(
      readApps,
      {
        ...entityOptions,
        registrationUrl,
        listings,
        onSkip: (reason) => console.warn('registry-adapter:', reason),
      },
      signer?.signSets,
      registrations
        ? {
            // One store read per half poll interval, shared like the catalog read.
            read: sharedRead(() => registrations.published(), pollMs / 2),
            isReserved: isReservedUrn,
            onError,
          }
        : undefined
    ),
    store,
    pollMs,
    sleep: abortableSleep,
    onError,
  });
  const entities = listings ? gateListings(polling, listingRelays) : polling;
  const docs = createDocFeed({
    source: liveSharedDocSource(),
    // Export only what content levels gate: an app whose levels flag is off publishes nothing.
    resolve: resolvers.exported,
    store,
    pollMs,
    sleep: abortableSleep,
    onError,
  });
  const privateRelays = parsePrivateRelays(process.env.REGISTRY_ADAPTER_PRIVATE_RELAYS);
  console.log(
    privateRelays.size > 0
      ? `registry-adapter: private streams ON for relays: ${[...privateRelays].join(', ')}`
      : 'registry-adapter: private streams off (REGISTRY_ADAPTER_PRIVATE_RELAYS unset)'
  );
  // Each private subscription's time to live, by step, on /metrics; a slow one logs its steps.
  let privateTiming: ReturnType<typeof privateFeedTiming> | undefined;
  if (privateRelays.size > 0) {
    privateTiming = privateFeedTiming(createPrivateFeedTimingMetrics(metricsRegistry), (line) =>
      console.warn(line)
    );
    serveMetrics('private feed timing');
  }
  const privateDocs =
    privateRelays.size > 0
      ? createPrivateDocFeed({
          relays: privateRelays,
          source: livePrivateDocSource(),
          resolve: resolvers.private,
          decide: liveDecideCollectionRead,
          runGateReadable: liveRunGateReadable,
          instanceRevoked: liveInstanceRevoked,
          store: createRedisSnapshotStore(
            undefined,
            STATES_KEPT_PER_STREAM,
            PRIVATE_STATE_RETENTION_SECONDS
          ),
          pollMs,
          sleep: abortableSleep,
          onError,
          timing: privateTiming,
          onReadHooked,
        })
      : undefined;
  // The bound is read only while the allowlist names a client: a bad value cannot stop the
  // adapter while level streams are off, and refuses to start once they are on.
  const levelConfig = parseLevelStreamConfig({
    clients: process.env.REGISTRY_ADAPTER_SHARED_LEVEL_CLIENTS,
    maxRecords: process.env.REGISTRY_ADAPTER_LEVEL_STREAM_MAX_RECORDS,
  });
  console.log(
    levelConfig
      ? `registry-adapter: level streams ON for clients: ${[...levelConfig.clients].join(
          ', '
        )} (bound ${levelConfig.maxRecords} records)`
      : 'registry-adapter: level streams off (REGISTRY_ADAPTER_SHARED_LEVEL_CLIENTS unset)'
  );
  let levelDocs: ReturnType<typeof createLevelFeed> | undefined;
  if (levelConfig) {
    const fill = createLevelStreamFill();
    createLevelStreamMetrics(metricsRegistry, fill);
    serveMetrics('level stream');
    levelDocs = createLevelFeed({
      clients: levelConfig.clients,
      source: liveLevelDocSource(),
      resolve: resolvers.level,
      store,
      pollMs,
      sleep: abortableSleep,
      maxRecords: levelConfig.maxRecords,
      fill,
      onError,
      onReadHooked,
    });
  }
  const viewerOn = viewerStreamsOn(process.env.REGISTRY_ADAPTER_VIEWER_STREAMS);
  console.log(
    viewerOn && privateRelays.size > 0
      ? 'registry-adapter: per-viewer streams ON for the private relays'
      : viewerOn
      ? 'registry-adapter: WARNING: REGISTRY_ADAPTER_VIEWER_STREAMS=1 but no private relay is listed: per-viewer streams off'
      : 'registry-adapter: per-viewer streams off (REGISTRY_ADAPTER_VIEWER_STREAMS unset)'
  );
  const viewerDocs =
    viewerOn && privateRelays.size > 0
      ? createViewerFeed({
          relays: privateRelays,
          source: liveViewerDocSource(),
          resolve: resolvers.viewer,
          maxRecords: parseViewerStreamMaxRecords(
            process.env.REGISTRY_ADAPTER_VIEWER_STREAM_MAX_RECORDS
          ),
          decide: liveDecideCollectionRead,
          runGateReadable: liveRunGateReadable,
          instanceRevoked: liveInstanceRevoked,
          store: createRedisSnapshotStore(
            undefined,
            STATES_KEPT_PER_STREAM,
            PRIVATE_STATE_RETENTION_SECONDS
          ),
          pollMs,
          sleep: abortableSleep,
          onError,
          onReadHooked,
        })
      : undefined;
  const adapter = composeAdapter(entities, docs, privateDocs, levelDocs, viewerDocs);

  const hubIssuer = (issuer || DEFAULT_HUB_ISSUER).replace(/\/+$/, '');
  const server = createRegistryServer(adapter, {
    onError,
    ...auth,
    onNeverServed,
    signing,
    keepAliveTimeoutMs: keepAliveTimeoutFromEnv(process.env),
    registrations: registrations
      ? createRegistrationRoutes({
          registrations,
          // The same issuer, keys and audience the read path's hub verifier uses (`auth.live.ts`).
          verify: createRegistrantVerifier({
            issuer: hubIssuer,
            jwksUri: process.env.AUTH_JWKS_URI || `${hubIssuer}/.well-known/jwks.json`,
            audience: resourceUrl || undefined,
            registrants: registrants ?? new Map(),
          }),
          resourceMetadataUrl: resourceMetadataUrl(resource),
          onError,
        })
      : undefined,
  });
  server.listen(port, () =>
    console.log(`registry-adapter: ${REGISTRY_NAMESPACE} serving ${served.join(', ')} on :${port}`)
  );
  const grpcServer = createGrpcServer(adapter, { onError, ...auth, onNeverServed });
  listenGrpc(grpcServer, grpcPort).then(
    (bound) => console.log(`registry-adapter: gRPC on :${bound}`),
    (err: unknown) => {
      console.error('registry-adapter: gRPC could not listen:', err);
      process.exit(1);
    }
  );
  const stop = () => {
    grpcServer.forceShutdown();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main();

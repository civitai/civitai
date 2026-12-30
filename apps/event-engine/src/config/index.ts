import * as dotenv from 'dotenv';
import { envTimeoutMs } from '@/utils/env-timeout';

dotenv.config();

const invalidVectorEnv: string[] = [];

/** An unset or blank value is the fallback; a malformed or out-of-range one is refused by assertVectorSyncConfig. */
function vectorInt(name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (!raw?.trim()) return fallback;
  const n = /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  if (n >= min && n <= max) return n;
  invalidVectorEnv.push(`${name}=${JSON.stringify(raw)} (an integer from ${min} to ${max})`);
  return fallback;
}

/** Vector-sync processes call this at startup: a typo'd number must not run on a silent default. */
export function assertVectorSyncConfig() {
  if (invalidVectorEnv.length) throw new Error(`invalid ${invalidVectorEnv.join(', ')}`);
}

/** The content search indexes' tables, streamed by CDC_CONTENT_ENABLED. Article already streams. */
export const CONTENT_CDC_TABLES = [
  'public.ComicProject',
  'public.ComicChapter',
  'public.Challenge',
  'public.ChallengeEvent',
  'public.Crucible',
  'public.Model3D',
  'public.TagsOnModel3D',
  'public.Storyline',
  'public.StorylineChapter',
  'public.Collection',
];

/**
 * Their unbounded text and JSON columns, kept out of the stream: content sync re-reads rows from
 * Postgres, and a record over the producer's size limit fails the connector task for every table.
 */
export const CONTENT_EXCLUDED_COLUMNS = {
  ComicProject: ['description', 'meta'],
  ComicChapter: ['earlyAccessConfig'],
  Challenge: [
    'description',
    'invitation',
    'judgingPrompt',
    'judgingCategories',
    'prizes',
    'entryPrize',
    'prizeDistribution',
    'metadata',
  ],
  ChallengeEvent: ['description'],
  Crucible: ['description', 'prizePositions', 'allowedResources', 'takedownReason'],
  Model3D: ['description', 'licenseDetails', 'generationParams', 'meta', 'gallerySettings'],
  Collection: ['description', 'metadata'],
};

/** A positive integer from the environment, else the fallback (blank, malformed, zero or negative). */
function positiveInt(raw: string | undefined, fallback: number) {
  const n = raw?.trim() && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  return n > 0 ? n : fallback;
}

export type SecondaryClickhouseConfig = {
  /** True only when METRICS_SECONDARY_TEE_ENABLED is exactly 'true' AND a URL is set. */
  enabled: boolean;
  url: string;
  username: string;
  password: string;
  database: string;
  /** Rows held for the secondary destination (queued + in flight) before the oldest are dropped. */
  maxQueueRows: number;
};

/**
 * The optional secondary ClickHouse destination for metric events. Off unless BOTH the switch
 * and the URL are set; read from the environment like every other event-engine setting, so
 * turning it off is an env change plus a restart.
 */
export function secondaryClickhouseConfig(
  env: NodeJS.ProcessEnv = process.env
): SecondaryClickhouseConfig {
  const url = env.CLICKHOUSE_SECONDARY_URL?.trim() ?? '';
  return {
    enabled: env.METRICS_SECONDARY_TEE_ENABLED === 'true' && url !== '',
    url,
    username: env.CLICKHOUSE_SECONDARY_USERNAME ?? 'default',
    password: env.CLICKHOUSE_SECONDARY_PASSWORD ?? '',
    database: env.CLICKHOUSE_SECONDARY_DATABASE?.trim() || 'metrics',
    maxQueueRows: positiveInt(env.METRICS_SECONDARY_TEE_MAX_QUEUE_ROWS, 200_000),
  };
}

export type PrimarySwapConfig = {
  /** True only when METRICS_PRIMARY_SWAP_ENABLED is exactly 'true'. */
  enabled: boolean;
};

/**
 * Whether the metric batcher writes to the secondary destination (CLICKHOUSE_SECONDARY_*) as its
 * primary, with the default ClickHouse demoted to a best-effort copy. Off unless exactly 'true'.
 */
export function primarySwapConfig(env: NodeJS.ProcessEnv = process.env): PrimarySwapConfig {
  return { enabled: env.METRICS_PRIMARY_SWAP_ENABLED === 'true' };
}

/**
 * Whether rows that handlers write to the metric events table themselves (rather than through
 * the metric batcher) are also handed to the secondary tee. Off unless exactly 'true'. Without
 * the primary swap it has no effect while the tee itself is off. Under the primary swap
 * (METRICS_PRIMARY_SWAP_ENABLED) it is ignored: handler rows always go to the secondary store,
 * which is then the batcher's primary.
 */
export function teeHandlerInsertsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.METRICS_TEE_HANDLER_INSERTS === 'true';
}

function embedClient(env: NodeJS.ProcessEnv) {
  const resource = env.ORCHESTRATOR_RESOURCE;
  const shared = !!resource && !!env.SERVICE_CLIENT_ID && !!env.SERVICE_CLIENT_SECRET;
  return {
    embedClientId: (shared ? env.SERVICE_CLIENT_ID : env.ORCHESTRATOR_CLIENT_ID) ?? '',
    embedClientSecret: (shared ? env.SERVICE_CLIENT_SECRET : env.ORCHESTRATOR_CLIENT_SECRET) ?? '',
    embedResource: resource || 'https://orchestration.civitai.com',
  };
}

export const config = {
  postgres: {
    connectionString: process.env.DATABASE_URL!,
    // Bounds on the event processor's pool, so a stalled database turns an awaited handler query into
    // an error instead of a partition that silently stops moving while its heartbeat keeps it in the
    // consumer group. connectionTimeoutMs covers both opening a connection and waiting for a free one.
    // queryTimeoutMs is client-side (pg's query_timeout), so it holds through any connection pooler.
    // Either set to 0 turns that bound off.
    connectionTimeoutMs: envTimeoutMs(process.env.PG_CONNECTION_TIMEOUT_MS, 5_000),
    queryTimeoutMs: envTimeoutMs(process.env.PG_QUERY_TIMEOUT_MS, 30_000),
  },
  clickhouse: {
    url: process.env.CLICKHOUSE_URL!,
    metricEventsTable: process.env.CLICKHOUSE_METRIC_EVENTS_TABLE ?? 'entityMetricEvents_month',
    secondary: secondaryClickhouseConfig(),
    primarySwap: primarySwapConfig(),
    teeHandlerInserts: teeHandlerInsertsEnabled(),
  },
  redis: {
    url: process.env.REDIS_URL!,
    cacheUpdatesEnabled: process.env.REDIS_CACHE_UPDATES_ENABLED !== 'false',
    // Idempotency window for the cache increment. A redelivered Kafka message
    // (rebalance/retry) re-applying the same delta is the cause of cache
    // doubling; a short-lived dedupe marker per (entity, metric, message)
    // makes the increment a no-op on replay. Redelivery from a rebalance lands
    // within seconds, so this only needs to cover the realistic replay gap.
    cacheDedupeTtlSeconds: parseInt(process.env.CACHE_DEDUPE_TTL_SECONDS ?? '3600'),
    // How often the reaction-farm exclusion list is re-read from ClickHouse. The
    // admin endpoint that writes it documents the effect as landing "within ~5
    // min", so matching that keeps the increment path no staler than the promise
    // already made about the aggregate. MetricExcludedUsers floors this at 1s —
    // it drives a setInterval, so an unparseable value would otherwise become a
    // 1ms query loop against ClickHouse from every pod.
    metricExclusionRefreshMs: parseInt(process.env.METRIC_EXCLUSION_REFRESH_MS ?? '300000', 10),
  },
  kafka: {
    brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
    consumerGroup: process.env.KAFKA_CONSUMER_GROUP ?? 'metric-event-watcher',

    // PostgreSQL tables monitored via Debezium CDC
    monitoredTables: [
      'public.UserEngagement',
      'public.ImageReaction',
      'public.ResourceReview',
      'public.CollectionItem',
      'public.CommentV3',
      'public.ImageResourceNew',
      'public.BuzzTip',
      'public.TagEngagement',
      'public.CollectionContributor',
      'public.ArticleReaction',
      'public.BountyEngagement',
      'public.BountyEntry',
      'public.BountyBenefactor',
      'public.BountyEntryReaction',
      'public.Outbox',
      'public.TagsOnPost',
      'public.TagsOnModels',
      'public.TagsOnImageNew',
      'public.TagsOnArticle',
      'public.TagsOnBounty',
      'public.Bounty',
      'public.Article',
      'public.ComicProjectEngagement',
    ],

    // Streamed by the connector but not consumed by the metrics watcher (only by
    // vector-sync), so each entry is opt-in. A watcher with DEBEZIUM_CONNECT_URL set
    // applies this list and recreates the connector on startup. Without it the
    // connector is configured outside this app, which must list the same tables (and
    // add them to the publication); the flags then only tell vector-sync processes
    // which tables to expect.
    cdcOnlyTables: [
      ...(process.env.CDC_IMAGE_ENABLED === 'true' ? ['public.Image'] : []),
      ...(process.env.CDC_MODEL_ENABLED === 'true' ? ['public.Model', 'public.ModelVersion'] : []),
      // Every content search index at once: each change to this list recreates the connector.
      ...(process.env.CDC_CONTENT_ENABLED === 'true' ? CONTENT_CDC_TABLES : []),
    ],

    // ClickHouse topics streamed directly to Kafka
    clickhouseTopics: [
      'clickhouse.modelVersionEvents',
      'clickhouse.jobs',
      'clickhouse.manual_events',
    ],
  },
  app: {
    nodeEnv: process.env.NODE_ENV ?? 'development',
    logLevel: process.env.LOG_LEVEL ?? 'info',
    batchInsertIntervalMs: parseInt(process.env.BATCH_INSERT_INTERVAL ?? '30') * 1000,
    workerPoolSize: parseInt(process.env.WORKER_POOL_SIZE ?? '10'),
    healthCheckPort: parseInt(process.env.HEALTH_CHECK_PORT ?? '3000'),
    // Outbox reconciliation poller. Drains rows a live CDC event never
    // processed (created pre-connector, during downtime, or handler failures).
    // Only claims rows older than the grace window so it never races the
    // real-time Kafka path.
    // DEFAULT ON (opt-out): the poller REQUIRES an `attempts` int column on the
    // "Outbox" table (civitai-db-schema migration 20260720120000_add_outbox_table,
    // now applied). Set OUTBOX_POLL_ENABLED=false to disable. See MIGRATION.md.
    outboxPollEnabled: process.env.OUTBOX_POLL_ENABLED !== 'false',
    outboxPollIntervalMs: parseInt(process.env.OUTBOX_POLL_INTERVAL ?? '300') * 1000,
    outboxPollGraceMs: parseInt(process.env.OUTBOX_POLL_GRACE ?? '300') * 1000,
    outboxPollBatchSize: parseInt(process.env.OUTBOX_POLL_BATCH_SIZE ?? '100'),
    // After this many failed attempts a row is "parked": the poller stops
    // re-selecting it (no infinite retry) and logs it for investigation.
    outboxMaxAttempts: parseInt(process.env.OUTBOX_MAX_ATTEMPTS ?? '5'),
  },
  axiom: {
    dataset: process.env.AXIOM_DATASET ?? 'civitai-event-watcher',
    token: process.env.AXIOM_TOKEN ?? '',
  },
  cache: {
    queryCache: {
      maxSize: parseInt(process.env.QUERY_CACHE_MAX_SIZE ?? 250 * 1024 * 1024 + ''), // max size in bytes
      syncEnabled: process.env.QUERY_CACHE_SYNC_ENABLED !== 'false', // default: true
      backupKey: process.env.QUERY_CACHE_BACKUP_KEY ?? 'query-cache:backup', // Redis key for backup
      chunkSize: parseInt(process.env.QUERY_CACHE_CHUNK_SIZE ?? '500000'), // entries per chunk (500k ~= 25-50MB uncompressed)
      // When sync is enabled: backup every 30min (cache is shared across instances)
      // When sync is disabled: backup every 5min (need frequent snapshots)
      get backupIntervalMs() {
        const envInterval = process.env.QUERY_CACHE_BACKUP_INTERVAL;
        if (envInterval) return parseInt(envInterval) * 1000;
        return this.syncEnabled ? 30 * 60 * 1000 : 5 * 60 * 1000;
      },
    },
    pgPoolMaxConnections: parseInt(process.env.PG_POOL_MAX_CONNECTIONS ?? '20'),
  },
  signals: {
    apiUrl: process.env.SIGNALS_API_URL ?? '',
    enabled: process.env.SIGNALS_ENABLED !== 'false',
    // Detached live-delta sends allowed in flight per process; over it a delta is skipped.
    maxInFlight: parseInt(process.env.SIGNALS_MAX_IN_FLIGHT ?? '128', 10),
  },
  spine: {
    url: process.env.SPINE_URL ?? '',
    apiKey: process.env.SPINE_API_KEY ?? '',
    kafkaCallbackUrl:
      process.env.SPINE_KAFKA_CALLBACK_URL ?? 'https://orchestrator-kafka.civitai.com/callback',
  },
  s3: {
    accessKey: process.env.S3_ACCESS_KEY ?? '',
    secretKey: process.env.S3_SECRET_KEY ?? '',
  },
  // The moderation review vector set (vector-sync/review-set). Both off by default: off, the process
  // refuses to start; with the set on and embedding off, it keeps the rows, sweeps and proves, but
  // sends nothing to the orchestrator.
  reviewSet: {
    enabled: process.env.REVIEW_VECTOR_SET_ENABLED === 'true',
    embedEnabled: process.env.REVIEW_VECTOR_SET_EMBED_ENABLED === 'true',
    consumerGroup: process.env.REVIEW_VECTOR_SET_CONSUMER_GROUP ?? 'review-vector-set',
    // Rows embedded per daily pass.
    dailyEmbedCap: vectorInt('REVIEW_VECTOR_SET_DAILY_EMBED_CAP', 100, 1, 10_000),
    // Between the daily passes (sweep, blob deletes, embed, proof).
    everyMs: vectorInt('REVIEW_VECTOR_SET_EVERY_MS', 24 * 60 * 60_000, 60_000),
  },
  // Semantic image search: see docs/features/semantic-image-search.md at the repo root.
  vectorSync: {
    consumerGroup: process.env.VECTOR_SYNC_CONSUMER_GROUP ?? 'image-vector-sync',
    modelConsumerGroup: process.env.VECTOR_MODEL_CONSUMER_GROUP ?? 'model-vector-sync',
    contentConsumerGroup: process.env.VECTOR_CONTENT_CONSUMER_GROUP ?? 'content-vector-sync',
    // The content consumer's domains, by name (e.g. "article,comic"); one is added per rollout step.
    contentDomains: (process.env.VECTOR_CONTENT_DOMAINS ?? '')
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean),
    pgPoolMax: vectorInt('VECTOR_PG_POOL_MAX', 4, 1),
    // Without these a query on a half-open connection never settles: the flush awaiting it holds
    // every later flush, and the consumer stops with nothing logged.
    // Longer than the event processor's: a backfill page or a reconcile range read is bigger. 0 = off.
    pgQueryTimeoutMs: envTimeoutMs(process.env.VECTOR_PG_QUERY_TIMEOUT_MS, 60_000),
    // Backfill and reconcile Jobs read bigger slices (a reconcile bucket is 100k ids through the
    // eligibility filter), and a slow one there only delays a Job, so their bound is looser.
    pgBatchQueryTimeoutMs: envTimeoutMs(process.env.VECTOR_PG_BATCH_QUERY_TIMEOUT_MS, 300_000),
    pgConnectionTimeoutMs: envTimeoutMs(process.env.VECTOR_PG_CONNECTION_TIMEOUT_MS, 30_000),
    // Off: nothing embeds (a paid call). The consumer and reconcile still delete and update
    // payloads; backfill refuses to run. Embedding also needs CDC_IMAGE_ENABLED, see
    // embedBlockedReason in vector-sync/sync.ts.
    embedEnabled: process.env.VECTOR_SYNC_EMBED_ENABLED === 'true',
    // Events for one image arriving within this window collapse into one re-read.
    debounceMs: vectorInt('VECTOR_SYNC_DEBOUNCE_MS', 5000, 0, 600_000),
    // The image consumer's embed step timeout. A workflow the orchestrator has not finished by then
    // expires, and its images are re-queued for a later flush instead of re-submitted inside this
    // one. 0 restores the 30-minute timeout with outage re-submits. Backfill, reconcile and the
    // other domains always use the 30-minute timeout.
    embedStepTimeoutSeconds: vectorInt('VECTOR_SYNC_EMBED_STEP_TIMEOUT_SECONDS', 300, 0, 1800),
    qdrantUrl: process.env.QDRANT_URL ?? 'http://localhost:6333',
    qdrantApiKey: process.env.QDRANT_API_KEY || undefined,
    // Writes go to the collection, reads to the alias, so a model migration can fill a new
    // collection while the old one keeps serving.
    collection: process.env.VECTOR_COLLECTION ?? 'images_wemm2b_256_v1',
    alias: process.env.VECTOR_ALIAS ?? 'images_semantic',
    // Semantic model search, the same way: the search service reads the alias.
    modelCollection: process.env.VECTOR_MODEL_COLLECTION ?? 'models_wemm2b_256_v1',
    modelAlias: process.env.VECTOR_MODEL_ALIAS ?? 'models_semantic',
    articleCollection: process.env.VECTOR_ARTICLE_COLLECTION ?? 'articles_wemm2b_256_v1',
    articleAlias: process.env.VECTOR_ARTICLE_ALIAS ?? 'articles_semantic',
    comicCollection: process.env.VECTOR_COMIC_COLLECTION ?? 'comics_wemm2b_256_v1',
    comicAlias: process.env.VECTOR_COMIC_ALIAS ?? 'comics_semantic',
    songCollection: process.env.VECTOR_SONG_COLLECTION ?? 'songs_wemm2b_256_v1',
    songAlias: process.env.VECTOR_SONG_ALIAS ?? 'songs_semantic',
    crucibleCollection: process.env.VECTOR_CRUCIBLE_COLLECTION ?? 'crucibles_wemm2b_256_v1',
    crucibleAlias: process.env.VECTOR_CRUCIBLE_ALIAS ?? 'crucibles_semantic',
    challengeCollection: process.env.VECTOR_CHALLENGE_COLLECTION ?? 'challenges_wemm2b_256_v1',
    challengeAlias: process.env.VECTOR_CHALLENGE_ALIAS ?? 'challenges_semantic',
    storylineCollection: process.env.VECTOR_STORYLINE_COLLECTION ?? 'storylines_wemm2b_256_v1',
    storylineAlias: process.env.VECTOR_STORYLINE_ALIAS ?? 'storylines_semantic',
    model3dCollection: process.env.VECTOR_MODEL3D_COLLECTION ?? 'models3d_wemm2b_256_v1',
    model3dAlias: process.env.VECTOR_MODEL3D_ALIAS ?? 'models3d_semantic',
    collectionCollection: process.env.VECTOR_COLLECTION_COLLECTION ?? 'collections_wemm2b_256_v1',
    collectionAlias: process.env.VECTOR_COLLECTION_ALIAS ?? 'collections_semantic',
    bountyCollection: process.env.VECTOR_BOUNTY_COLLECTION ?? 'bounties_wemm2b_256_v1',
    bountyAlias: process.env.VECTOR_BOUNTY_ALIAS ?? 'bounties_semantic',
    videoCollection: process.env.VECTOR_VIDEO_COLLECTION ?? 'videos_wemm2b_256_v1',
    videoAlias: process.env.VECTOR_VIDEO_ALIAS ?? 'videos_semantic',
    // Image CDN base the edge URLs are built on (the main app's NEXT_PUBLIC_IMAGE_LOCATION).
    imageLocation: process.env.VECTOR_IMAGE_LOCATION ?? '',
    orchestratorEndpoint: process.env.ORCHESTRATOR_ENDPOINT ?? '',
    embedToken: process.env.VECTOR_EMBED_TOKEN ?? '',
    // The app's hub service client, used for the orchestrator once ORCHESTRATOR_RESOURCE is set (or
    // under its earlier ORCHESTRATOR_CLIENT_* names); without it, the classical VECTOR_EMBED_TOKEN.
    ...embedClient(process.env),
    hubUrl: process.env.AUTH_HUB_INTERNAL_URL ?? process.env.AUTH_JWT_ISSUER ?? '',
    // Orchestrator jobs in flight per process: one per step, i.e. per image. An upper bound: the
    // orchestrator's per-account quota (its RateLimit headers) usually lowers it.
    embedMaxInFlight: vectorInt('VECTOR_EMBED_MAX_IN_FLIGHT', 500, 1),
    embedMaxRetries: vectorInt('VECTOR_EMBED_MAX_RETRIES', 8, 0),
    // Wait before re-sending a submit that may have been accepted (ephemeral workflows don't dedupe).
    embedResubmitDelaySeconds: vectorInt('VECTOR_EMBED_RESUBMIT_DELAY_SECONDS', 120, 0, 3600),
    // How long after a batch's first attempt an outage (expired, canceled, all failed) may be re-submitted.
    embedOutageRetrySeconds: vectorInt('VECTOR_EMBED_OUTAGE_RETRY_SECONDS', 900, 0, 7200),
    // Backfill and reconcile steps submitted per second per process, cache hits included; 0 is unlimited.
    embedMaxStepsPerSecond: vectorInt('VECTOR_EMBED_MAX_STEPS_PER_SECOND', 10, 0, 1000),
    // false: ignore the orchestrator's in-flight quota headers (429s still hold); anything else honours them.
    embedHonorQuota: process.env.VECTOR_EMBED_HONOR_QUOTA !== 'false',
    // Inputs per workflow, 1 to 128.
    embedBatchSize: vectorInt('VECTOR_EMBED_BATCH_SIZE', 128, 1, 128),
    embedVideo: process.env.VECTOR_EMBED_VIDEO === 'true',
  },
};

/**
 * Whether a vector-sync domain may embed: the global switch, then VECTOR_<NAME>_EMBED_ENABLED
 * ('true' or 'false'), else the domain's default.
 */
export function domainEmbedEnabled(name: string, byDefault = false) {
  if (!config.vectorSync.embedEnabled) return false;
  const own = process.env[`VECTOR_${name.toUpperCase()}_EMBED_ENABLED`];
  return own === undefined ? byDefault : own === 'true';
}

export function validateConfig() {
  const required = ['DATABASE_URL', 'CLICKHOUSE_URL', 'REDIS_URL'];

  const missing = required.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
}

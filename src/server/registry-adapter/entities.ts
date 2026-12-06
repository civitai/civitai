/**
 * Every entity the adapter serves, built from one read of the catalog. Pure: the reads are in
 * `catalog-source.ts`, so this is the whole mapping from platform rows to registry entities.
 */
import type { Audience } from '~/server/registry-adapter/audience';
import { audienceAdmits, isKnownRating } from '~/server/registry-adapter/audience';
import type { Entity } from '~/server/registry-adapter/protocol';
import {
  JSON_SCHEMA_DIALECT,
  collectionSchemaDocuments,
  deriveCollectionMajors,
  exportedCollections,
  manifestHistory,
  manifestHistoryAsOf,
} from '~/server/registry-adapter/collection-schema';
import type {
  EnforcedManifest,
  MajorDerivation,
} from '~/server/registry-adapter/collection-schema';
import type { ListingStoreFields } from '~/server/registry-adapter/catalog-source';
import type { ApprovedRelease } from '~/server/registry-adapter/release';
import {
  ENTITY_SCHEMA_DOCUMENTS,
  STORE_LISTING_SCHEMA_DOCUMENT,
} from '~/server/registry-adapter/schemas';
import { sortedKeyJson, releaseBody, sha256Hex } from '~/server/registry-adapter/release';
import {
  APP_RELEASE_SCHEMA,
  APP_SCHEMA,
  STORE_LISTING_SCHEMA,
  REGISTRY_NAMESPACE,
  SERVICE_SCHEMA,
  parseCollectionSchemaUrn,
  registryUrn,
} from '~/server/registry-adapter/urn';
import type { UrnRef } from '~/server/registry-adapter/urn';
import type { AppStorageFeature } from '~/shared/constants/block-storage.constants';
import { APP_STORAGE_ENABLED_FEATURES } from '~/shared/constants/block-storage.constants';

/**
 * The schema stream is the root (registry spec, "Schemas"): JSON Schema 2020-12's own meta-schema,
 * {@link JSON_SCHEMA_DIALECT}, the `$schema` every schema body declares. Every schema entity claims
 * it.
 */
export const SERVED_SCHEMAS = [
  JSON_SCHEMA_DIALECT,
  APP_SCHEMA,
  APP_RELEASE_SCHEMA,
  SERVICE_SCHEMA,
] as const;

/** The schemas served: {@link SERVED_SCHEMAS}, plus the listing schema while it is switched on. */
export function servedSchemas({ listings = false }: { listings?: boolean } = {}): string[] {
  return listings ? [...SERVED_SCHEMAS, STORE_LISTING_SCHEMA] : [...SERVED_SCHEMAS];
}

export const RUNTIME_URN = registryUrn({ kind: 'runtime', name: 'iframe', major: 1 });
export const APP_SEARCH_URN = registryUrn({ kind: 'service', name: 'app-search', major: 1 });
export const APP_DATA_URN = registryUrn({ kind: 'service', name: 'app-data', major: 1 });
export const APP_CATALOG_URN = registryUrn({ kind: 'service', name: 'app-catalog', major: 1 });
export const APP_STORAGE_URN = registryUrn({ kind: 'service', name: 'app-storage', major: 1 });
export const APP_WORKFLOWS_URN = registryUrn({ kind: 'service', name: 'app-workflows', major: 1 });
export const APP_SUBMIT_URN = registryUrn({ kind: 'service', name: 'app-submit', major: 1 });
export const BLOCK_TOKEN_EXCHANGE_URN = registryUrn({
  kind: 'service',
  name: 'block-token-exchange',
  major: 1,
});
/** The service registration API (`registrations.ts`): the entity of the endpoint itself. */
export const REGISTRATION_URN = registryUrn({ kind: 'service', name: 'registration', major: 1 });

/** One listed app, as the catalog read found it. */
export type CatalogApp = {
  listing: {
    slug: string;
    kind: 'onsite' | 'offsite';
    name: string;
    tagline: string | null;
    category: string | null;
    contentRating: string | null;
    iconUrl: string | null;
    creatorUsername: string | null;
    externalUrl: string | null;
    sourceRepoUrl: string | null;
    /** The slug of the app this one was forked from, only when that app is in the same catalog. */
    forkOf: string | null;
    /** Its store fields, read only while the listing stream is on (`readCatalog`). */
    store?: ListingStoreFields;
  };
  /** The backing block of an on-site listing. */
  block: {
    id: string;
    blockId: string;
    version: string;
    status: string;
    contentRating: string;
    manifest: unknown;
    /**
     * `app_blocks.updated_at`: the enforced manifest's revision, which cuts the approved history
     * (`manifestHistoryAsOf`). Absent or null: no cut.
     */
    updatedAt?: Date | null;
  } | null;
  /** Approved publish requests of the block, in review order. */
  approved: Array<{ id: string } & Omit<ApprovedRelease, 'slug'>>;
};

/**
 * What a document stream's resolver reads of an app (`doc-streams.ts`): its block, its approved
 * releases and its listing's rating. A {@link CatalogApp} is one; so is an app of the
 * document-stream read (`readDocStreamApps`), which carries no other listing field.
 */
export type DocStreamApp = {
  listing: Pick<CatalogApp['listing'], 'contentRating'>;
  block: CatalogApp['block'];
  approved: CatalogApp['approved'];
};

/**
 * A block's enforced manifest and its revision, as `manifestHistoryAsOf` takes them: every
 * derivation of an app's majors here is the approved history AS OF the block it was read with.
 */
export function enforcedManifestOfBlock(
  block: Pick<NonNullable<CatalogApp['block']>, 'manifest' | 'updatedAt'>
): EnforcedManifest {
  return { manifest: block.manifest, revision: block.updatedAt?.toISOString() ?? null };
}

/**
 * The content rating an app entity publishes: the listing's if known ({@link isKnownRating},
 * `xxx` included, so a listing rated `xxx` is published as `xxx` and never as its block's rating),
 * else the block's if known, else whichever is set (null if neither), which `audienceAdmits`
 * fails closed on. A shared document has none of its own (`doc-streams.ts`).
 */
export const appContentRating = (app: Pick<DocStreamApp, 'listing' | 'block'>): string | null => {
  const listing = app.listing.contentRating;
  const block = app.block?.contentRating ?? null;
  if (isKnownRating(listing)) return listing;
  if (isKnownRating(block)) return block;
  const set = (r: string | null) => (r !== null && r.trim() !== '' ? r : null);
  return set(listing) ?? set(block);
};

/**
 * Every entity of one read, by schema. `unavailable` names the schemas whose part of the read
 * failed: a subscription to one ends `unavailable` (`cursor.ts`) rather than read its set as
 * empty, which would send every entity it held as a delete.
 */
export type EntitySets = Map<string, Entity[]> & { unavailable?: ReadonlySet<string> };

/**
 * The entity schemas that carry an app's content, and so its rating, and are narrowed per
 * audience (`audience.ts` describes how). The schema stream ({@link JSON_SCHEMA_DIALECT}) is one:
 * beside the fixed entity schemas it holds every collection schema,
 * whose URN names its app and whose body is that app's declared schema. The one schema left out,
 * `service`, holds the runtime record and the platform's own services (app search, app data, the
 * site's app APIs, the block token exchange), which belong to no app.
 */
export const RATED_SCHEMAS: ReadonlySet<string> = new Set([
  APP_SCHEMA,
  APP_RELEASE_SCHEMA,
  STORE_LISTING_SCHEMA,
  JSON_SCHEMA_DIALECT,
]);

/** The fixed entity schema documents: on the schema stream, and belonging to no app. */
const ENTITY_SCHEMA_URNS: ReadonlySet<string> = new Set(
  ENTITY_SCHEMA_DOCUMENTS.map((doc) => doc.$id as string)
);

const ratingOfBody = (body: unknown): string | null => {
  const rating = (body as { contentRating?: unknown } | null)?.contentRating;
  return typeof rating === 'string' ? rating : null;
};

/**
 * The app URN an entity of `schema` carries the content of: the app itself, a release's `app`,
 * a collection schema's app (by its URN). Null for an entity of no app: a fixed entity schema,
 * which every audience reads, or one this adapter cannot attribute, which none does.
 */
function appUrnOf(schema: string, e: Entity): unknown {
  if (schema === APP_SCHEMA) return e.urn;
  if (schema === APP_RELEASE_SCHEMA || schema === STORE_LISTING_SCHEMA) {
    return (e.body as { app?: unknown } | null)?.app;
  }
  const parsed = parseCollectionSchemaUrn(e.urn);
  return parsed ? registryUrn({ kind: 'app', slug: parsed.slug }) : null;
}

/**
 * The entities of `schema` that `audience` may read, from one read of every entity: the narrowing
 * `audience.ts` describes, applied to the catalog. Specific to this function:
 *   - the rating an app, its releases and its collection schemas are admitted by is the
 *     `contentRating` of the app entity's body ({@link appContentRating}, the rating the document
 *     streams narrow by too);
 *   - an entity whose app entity is not in the read has no rating to admit, so it is not sent;
 *   - on the schema stream the fixed entity schemas are sent to everyone;
 *   - an app's `forkOf` names another app: it is dropped from the body sent to an audience that
 *     may not read that app (the entity's `rev` is that body's, so a re-rating of the parent
 *     reaches the fork's subscribers as an upsert with or without it, and an entity whose body
 *     differs per audience has a rev per audience);
 *   - the listing stream, and the listing schema's document on the schema stream, reach only an
 *     audience admitted to listings (`withListings`, `listing-stream.ts`); every other audience
 *     reads them as absent, as it did before they existed;
 *   - a schema outside {@link RATED_SCHEMAS} is returned whole.
 * Pure; the polling adapter memoizes it per read (`createReadableMemo` in `cursor.ts`).
 */
export function readableBy(sets: EntitySets, schema: string, audience: Audience): Entity[] {
  const all = sets.get(schema) ?? [];
  if (!RATED_SCHEMAS.has(schema)) return all;
  if (schema === STORE_LISTING_SCHEMA && !audience.listings) return [];
  // First wins, as a stream serves a duplicate URN (`cursor.ts`).
  const ratings = new Map<string, string | null>();
  for (const app of sets.get(APP_SCHEMA) ?? []) {
    if (!ratings.has(app.urn)) ratings.set(app.urn, ratingOfBody(app.body));
  }
  const admitted = (appUrn: unknown): boolean =>
    typeof appUrn === 'string' &&
    ratings.has(appUrn) &&
    audienceAdmits(audience, ratings.get(appUrn));
  const readable = all.filter(
    (e) =>
      (schema === JSON_SCHEMA_DIALECT && ENTITY_SCHEMA_URNS.has(e.urn)) ||
      (schema === JSON_SCHEMA_DIALECT &&
        e.urn === STORE_LISTING_SCHEMA &&
        audience.listings === true) ||
      admitted(appUrnOf(schema, e))
  );
  if (schema === STORE_LISTING_SCHEMA) {
    // The body, and so its rev, differ per audience: its media items by their own ratings, and its
    // fork parent's slug, like the app entity's `forkOf`, only for an audience that may read the
    // parent (otherwise it is still a fork, of a parent this audience cannot name).
    const parentAdmitted = (slug: string): boolean => {
      try {
        return admitted(registryUrn({ kind: 'app', slug }));
      } catch {
        return false;
      }
    };
    // Its sub-listings, like its media, by their own ratings: an item whose card rating the
    // audience may not read is left out, and an item image rated above what it may read is dropped
    // from the item (the item stays, as the store shows it with its parent's cover instead).
    const ratingAdmitted = (rating: unknown) =>
      (typeof rating === 'string' || rating === null) && audienceAdmits(audience, rating);
    return readable.map((e) => {
      const body = e.body as {
        media?: Array<{ rating?: unknown }>;
        subListings?: Array<{ cardContentRating?: unknown; image?: { rating?: unknown } | null }>;
        forkOf?: { slug?: unknown } | null;
      } & Record<string, unknown>;
      const media = (body.media ?? []).filter(
        (m) => typeof m.rating === 'string' && audienceAdmits(audience, m.rating)
      );
      const allSubListings = body.subListings ?? [];
      const subListings = allSubListings
        .filter((item) => ratingAdmitted(item.cardContentRating ?? null))
        .map((item) =>
          item.image &&
          !(typeof item.image.rating === 'string' && ratingAdmitted(item.image.rating))
            ? { ...item, image: null }
            : item
        );
      const subListingsNarrowed =
        subListings.length !== allSubListings.length ||
        subListings.some((item, i) => item !== allSubListings[i]);
      const parent = body.forkOf?.slug;
      const hideParent = typeof parent === 'string' && !parentAdmitted(parent);
      if (media.length === (body.media ?? []).length && !subListingsNarrowed && !hideParent) {
        return e;
      }
      return entity(e.urn, STORE_LISTING_SCHEMA, {
        ...body,
        media,
        ...(body.subListings ? { subListings } : {}),
        ...(hideParent ? { forkOf: { slug: null } } : {}),
      });
    });
  }
  if (schema !== APP_SCHEMA) return readable;
  return readable.map((e) => {
    const { forkOf, ...rest } = (e.body ?? {}) as { forkOf?: unknown } & Record<string, unknown>;
    return forkOf === undefined || admitted(forkOf) ? e : entity(e.urn, APP_SCHEMA, rest);
  });
}

/**
 * A `service@v1` entity of `urn` with `body`, built exactly as the platform's own service entities
 * are: a registered service (`registrations.ts`) whose body equals an env-built one has the same
 * `rev`, so replacing one with the other is no change on the stream.
 */
export const serviceEntity = (urn: string, body: unknown): Entity =>
  entity(urn, SERVICE_SCHEMA, body);

function entity(urn: string, schema: string, body: unknown): Entity {
  const schemas = [schema];
  return { urn, schemas, rev: sha256Hex(sortedKeyJson({ schemas, body })).slice(0, 16), body };
}

/*
 * The machine-readable fields of a service body (`auth`, `api`, `health`), read from the route
 * code each describes, not from its prose. None names an owning `app`: these are the platform's
 * own services. A field is left out where the code does not settle it.
 */

/**
 * The site's unauthenticated health route: `src/pages/api/readyz.ts`, 200 once the server is
 * warm. (`/api/live`, `/api/ready` and `/api/health` need the probe token.)
 */
// The site's readiness route says whether a web server is warm; it is the runtime's health. The
// /api/v1 services carry no health URL: that route is not served by the servers they run on.
const siteHealth = (baseUrl: string) => ({ url: `${baseUrl}/api/readyz` });

// The version segment of an endpoint path (…/data/v1 → v1), so api.version cannot disagree with
// an endpoint set from the environment. No segment, no api field.
function pathApi(endpoint: string): { api?: { version: string } } {
  const version = new URL(endpoint).pathname.split('/').find((s) => /^v\d+$/.test(s));
  return version ? { api: { version } } : {};
}

/** The hub's token endpoint path, under its issuer ({@link blockTokenExchangeEndpoint}). */
const HUB_TOKEN_PATH = '/api/auth/oauth/token';

/**
 * The hub's unauthenticated health route (`apps/auth/src/routes/api/health/+server.ts`), beside
 * its token endpoint under the issuer; none when `endpoint` is not the hub's token endpoint.
 */
function hubHealth(endpoint: string): { url: string } | undefined {
  if (!endpoint.endsWith(HUB_TOKEN_PATH)) return undefined;
  return { url: `${endpoint.slice(0, -HUB_TOKEN_PATH.length)}/api/health` };
}

/**
 * The runtime record has no `auth` or `api`: its endpoint is the site's app pages, not an API a
 * client calls with a token.
 */
export function runtimeEntity(baseUrl: string): Entity {
  return entity(RUNTIME_URN, SERVICE_SCHEMA, {
    name: 'Civitai app runtime',
    kind: 'app-runtime',
    description:
      'Runs Civitai app releases in a sandboxed iframe on civitai.com. Open a release with the launch template; submit an app with the submit page.',
    reads: APP_RELEASE_SCHEMA,
    endpoint: `${baseUrl}/apps`,
    parameters: {
      namespace: REGISTRY_NAMESPACE,
      launch: `${baseUrl}/apps/run/{slug}`,
      submit: `${baseUrl}/apps/submit`,
    },
    health: siteHealth(baseUrl),
  });
}

/**
 * The app search service: the app index's `GET {endpoint}?q=&kind=&category=&limit=`, answering
 * over the app entities anyone may read. The text describes what that endpoint does, so a change
 * to its matching, filters or defaults changes this body too.
 */
export function appSearchEntity(endpoint: string): Entity {
  return entity(APP_SEARCH_URN, SERVICE_SCHEMA, {
    name: 'App search',
    kind: 'search',
    description:
      'Finds Civitai apps by name, slug, tagline or creator: every word of q must be a prefix of a word of one of them. SFW apps only. Answers JSON: { results: [{ urn, slug, name, tagline, kind, category, rating, iconUrl, creator }] }, best match first.',
    reads: APP_SCHEMA,
    endpoint,
    parameters: {
      q: "Words to look for; each must start a word of the app's name, slug, tagline or creator. Every app, by name, unless given.",
      kind: 'onsite or offsite. Both unless given.',
      category: 'Only apps of this category.',
      limit: 'How many results at most, 1 to 50. 20 unless given.',
    },
    // `GET /search` reads no credential (apps/app-index-go/internal/api). No `api`: its path names
    // no version. No `health`: its health routes are not part of its public API.
    auth: { required: false },
  });
}

/**
 * The app data service: app-data-go's REST surface over the records of an app's declared storage
 * collections, under `{endpoint}/apps/{slug}/...`. Like {@link appSearchEntity}, the text describes
 * what that service does (its routes in `apps/app-data-go/internal/api` and `internal/writes`), so
 * a change to its routes, parameters or auth changes this body too. No `reads`: its records are
 * each of an app's own collection schemas, not one schema's entities.
 */
export function appDataEntity(endpoint: string): Entity {
  return entity(APP_DATA_URN, SERVICE_SCHEMA, {
    name: 'App data',
    kind: 'data',
    description:
      "Reads and writes a Civitai app's stored records: the signed-in viewer's own data, and the app's shared collections, in the storage collections its approved manifest declares. A separate service in front of the site's document store (service/app-storage@1): it answers reads from the registry's document streams, falling back to the site's store, and forwards writes to the site. It is for app clients outside the site, an app's own OAuth client acting for its user, and for an App Block whose app the site has moved here, whose SDK is then told this service's URL instead of the site's store. Authorization: Bearer, an App Block token or a Civitai OAuth access token of the app's own OAuth client; an OAuth token's reads also need its AppDataRead scope. There is no separate write scope: the app's storage scope covers writes as well as reads. The site checks every write against the app's approved manifest: declared collections only, and in a shared collection only as its write rule allows (by default each document only by its author, and authoring one needs the viewer's grant of the app's publish scope). Paths are under the endpoint: GET /apps/{slug}/collections/{collection}/records lists records, answering JSON { source, items: [{ key, rev, version, data }] } (a shared collection's list also nextCursor); GET .../records/{key} gets one, as { item }; POST .../records creates one; PUT .../records/{key} writes one; DELETE .../records/{key} deletes one; PUT and DELETE .../records/@me or .../records/@me/{parent} write or delete the viewer's own record of a viewer-keyed collection, and GET reads it in a shared one; GET /apps/{slug}/info answers the viewer's storage usage and limits. A POST or PUT body is a JSON object.",
    endpoint,
    parameters: {
      slug: 'Path: the app whose collection is read or written.',
      collection: "Path: a storage collection declared in the app's manifest.",
      key: 'Path: a record key, 1 to 128 of A-Z a-z 0-9 . _ : -',
      parent: 'Path, @me/{parent} only: 1 to 96 of A-Z a-z 0-9 . _ -',
      major:
        "The collection schema major to read or write. The collection's current major unless given.",
      keyPrefix: 'List only the records whose key starts with this.',
      minSeq:
        'Read only: the highest seq a write of the app answered; the read reflects at least that write, or answers 503 floor_not_met with Retry-After.',
      ifVersion: 'DELETE only: delete only while the record is at this version.',
      limit: "Shared collection's list only: records per page, 1 to 100. 25 unless given.",
      cursor: "Shared collection's list only: the previous page's nextCursor.",
      sort: "Shared collection's list only: key or -key. key unless given.",
      author: "Shared collection's list only: me, for the viewer's own records only.",
    },
    // No `scopes`: none holds for every call and token kind (an OAuth token's reads need
    // AppDataRead; its writes, and a block token's calls, the app's storage scope). No `health`:
    // its health routes are not part of its public API.
    auth: { required: true, scheme: 'bearer', tokens: ['app-block', 'oauth'] },
    ...pathApi(endpoint),
  });
}

// The site's app APIs at {baseUrl}/api/v1; entities.routes.test.ts pins every route a body names,
// and every health URL, to a route file.

/**
 * The store catalog: `src/pages/api/v1/apps/index.ts` (list) and `[slug].ts` (detail), the public
 * REST front of the `/apps` marketplace.
 */
export function appCatalogEntity(baseUrl: string): Entity {
  return entity(APP_CATALOG_URN, SERVICE_SCHEMA, {
    name: 'App catalog',
    kind: 'catalog',
    description:
      "Lists and reads the Civitai apps published in the store, as the site's app store shows them. Authorization is optional: Bearer, a Civitai API key or OAuth access token, reads at the caller's own browsing level; without one (or with an invalid one) the caller reads the public catalog at PG only. An app whose content rating is outside the caller's browsing level is not listed, and a mature app only on civitai.red. GET / lists apps, answering JSON { items, metadata: { nextCursor, nextPage } }; GET /{slug} answers one app's detail (its card fields, gallery and the actions its manifest declares), or 404 when it is not published or the caller may not see it. Rate limited per caller; every error answers JSON { error, message, code }.",
    reads: APP_SCHEMA,
    endpoint: `${baseUrl}/api/v1/apps`,
    parameters: {
      slug: 'Path, GET /{slug} only: the app.',
      kind: 'List only: all, onsite or offsite. all unless given.',
      category: 'List only: only apps of this store category.',
      sort: 'List only: top-rated, popular, newest or name. top-rated unless given.',
      limit: 'List only: apps per page, 1 to 50. 20 unless given.',
      cursor: "List only: the previous page's metadata.nextCursor.",
    },
    // `MixedAuthEndpoint`: a bearer API key or OAuth token, or the site's session cookie, and
    // without one the caller reads anonymously. No scope is required to call it.
    auth: {
      required: false,
      scheme: 'bearer',
      tokens: ['api-key', 'oauth'],
    },
    api: { version: 'v1' },
  });
}

/**
 * The site's App Blocks document store: `src/pages/api/v1/blocks/storage/[[...path]].ts`, whose
 * paths and gates are `src/server/services/apps/doc-store-api.ts`. No `reads`, like
 * {@link appDataEntity}: its documents are each of an app's own collection schemas.
 */
export function appStorageEntity(baseUrl: string): Entity {
  return entity(APP_STORAGE_URN, SERVICE_SCHEMA, {
    name: 'App storage',
    kind: 'data',
    description:
      "Reads and writes a Civitai app's documents in the site's own document store on civitai.com: the signed-in viewer's own documents, and the app's shared collections, in the storage collections its approved manifest declares. This is the store an App Block running on civitai.com reads and writes directly with its block token; the app data service (service/app-data@1) is a separate service in front of the same store, for app clients outside the site and for the apps the site moves to it. Authorization: Bearer, an App Block token or a Civitai OAuth access token of the app's own OAuth client, carrying the app's apps:storage scope; writing a document into a shared collection that viewers author also needs the viewer's grant of apps:storage:publish. GET / answers the app's declared collections and its storage limits; GET /{collection} lists documents, answering JSON { items, nextCursor }; POST /{collection} creates one; POST /_get/{collection} reads up to 100 by key, body { keys }; GET, PUT and DELETE /{collection}/{key} read, write or delete one; GET, PUT and DELETE /{collection}/@me and /{collection}/@me/{parent} do the same for the viewer's own document of a viewer-keyed collection. A document answers as { key, data, version, createdAt, updatedAt, author }. A POST or PUT body is a JSON object. Errors answer JSON { code, message, error }; 503 storage_disabled while the store is off.",
    endpoint: `${baseUrl}/api/v1/blocks/storage`,
    parameters: {
      collection: "Path: a storage collection declared in the app's manifest.",
      key: 'Path: a document key, 1 to 128 of A-Z a-z 0-9 . _ : -',
      parent: 'Path, @me/{parent} only: the parent key of a parent+viewer keyed collection.',
      from: "Any collection route: the slug of another app whose collection this app's manifest imports; the call runs in that app, as the same viewer. This app unless given.",
      keyPrefix: 'List only: only the documents whose key starts with this.',
      sort: 'List only: key, createdAt, updatedAt or a declared index, prefixed - for descending. key unless given.',
      limit: 'List only: documents per page, 1 to 100. 25 unless given.',
      cursor: "List only: the previous page's nextCursor.",
      author: "List only: me, for the viewer's own documents only.",
      'where[field]': 'List only: only the documents whose declared index field equals this.',
    },
    // `withBlockScope` with `requiredScope: 'apps:storage'`: a block JWT, or a hub OAuth token of
    // an app's own client; the store refuses a call with no block claims.
    auth: {
      required: true,
      scheme: 'bearer',
      tokens: ['app-block', 'oauth'],
      scopes: ['apps:storage'],
    },
    api: { version: 'v1' },
  });
}

/**
 * An app's generation workflows on the orchestrator: `src/pages/api/v1/blocks/workflows/*.ts`,
 * the REST twins of the block bridge's workflow messages.
 */
export function appWorkflowsEntity(baseUrl: string): Entity {
  return entity(APP_WORKFLOWS_URN, SERVICE_SCHEMA, {
    name: 'App generation workflows',
    kind: 'orchestration',
    description:
      "Runs and tracks a Civitai app's generations on the orchestrator, spending the signed-in viewer's Buzz within the per-generation budget the app's token carries and the viewer's daily and per-app caps. Authorization: Bearer, an App Block token (not an OAuth access token) carrying the app's ai:write:budgeted scope; a signed-out viewer is refused. Every route is a POST with a JSON body: POST /estimate, body { body }, prices a workflow without running it; POST /submit, body { body, idempotencyKey }, runs it (a retry with the same idempotencyKey is never charged twice); POST /poll, body { workflowId, waitSeconds }, reads one; POST /cancel, body { workflowId }, cancels one; each answers { snapshot }. POST /query, body { cursor, limit }, lists this app's own workflows of the viewer, answering { workflows, cursor }. A workflow is readable only by the viewer it was run for and only through the app that ran it. A budget refusal answers 200 with a failed snapshot quoting the price.",
    endpoint: `${baseUrl}/api/v1/blocks/workflows`,
    parameters: {
      body: 'estimate and submit: the workflow to run, as the App Blocks SDK builds it.',
      idempotencyKey: 'submit only, required: 1 to 64 of A-Z a-z 0-9 _ -',
      workflowId: 'poll and cancel: the id a submit answered.',
      waitSeconds:
        'poll only: how long the read may wait for the workflow to change, at most 15. No wait unless given.',
      cursor: "query only: the previous page's cursor.",
      limit: 'query only: workflows per page, 1 to 50. 20 unless given.',
    },
    // `withBlockScope` with `requiredScope: 'ai:write:budgeted'`; the procedures then verify the
    // bearer as a block JWT (`authorizeBlockBridgeToken`), so an OAuth token is refused.
    auth: {
      required: true,
      scheme: 'bearer',
      tokens: ['app-block'],
      scopes: ['ai:write:budgeted'],
    },
    api: { version: 'v1' },
  });
}

/**
 * App submission for the `civitai` CLI: `src/pages/api/v1/blocks/submit-version.ts` and
 * `submissions.ts`, bearer-authenticated twins of the site's own submit page.
 */
export function appSubmitEntity(baseUrl: string): Entity {
  return entity(APP_SUBMIT_URN, SERVICE_SCHEMA, {
    name: 'App submit',
    kind: 'submit',
    description:
      "Submits a Civitai app version for review, and reads the review and deploy state of the caller's own submissions; what the civitai CLI's app submit uses. Authorization: Bearer, a Civitai API key of the author, or an OAuth access token carrying the AppBlocksSubmit scope; while the site enforces API key scopes, the key must be a Full Access key or carry AppBlocksSubmit. The author must be allowed to publish apps and not banned. POST /submit-version, body { bundleBase64, sourceCommit, sourceDirty }, submits the bundle, a base64 ZIP of at most 50 MiB whose manifest names the app and version, answering JSON { publishRequestId, slug, version, status, listing }. GET /submissions answers { submissions } of the caller's own, newest first; with id, { submission }. Both are rate limited.",
    endpoint: `${baseUrl}/api/v1/blocks`,
    parameters: {
      bundleBase64: 'POST /submit-version, required: the app bundle, a base64 ZIP.',
      sourceCommit:
        'POST /submit-version: the 40-character git commit the bundle was built from. Unknown unless given.',
      sourceDirty:
        'POST /submit-version: true or false, whether that checkout had uncommitted changes. Unknown unless given.',
      id: 'GET /submissions: one submission, by its publishRequestId.',
      blockId: "GET /submissions: only this app's submissions, by its slug.",
    },
    // `getSessionFromBearerToken` then `checkAppBlocksCliCredential`: a personal API key, or an
    // OAuth token only with AppBlocksSubmit (a Full Access key passes without it).
    auth: {
      required: true,
      scheme: 'bearer',
      tokens: ['api-key', 'oauth'],
      scopes: ['AppBlocksSubmit'],
    },
    api: { version: 'v1' },
  });
}

/**
 * The hub's block token exchange: `POST {issuer}/api/auth/oauth/token` with the block token
 * subject type, served by `apps/auth/src/routes/api/auth/oauth/token/+server.ts` and
 * `apps/auth/src/lib/server/oauth/block-exchange.ts`. The token it mints is the one this
 * adapter's private feed reads with (`auth.jwt.ts`).
 */
export function blockTokenExchangeEntity(endpoint: string): Entity {
  const health = hubHealth(endpoint);
  return entity(BLOCK_TOKEN_EXCHANGE_URN, SERVICE_SCHEMA, {
    name: 'Block token exchange',
    kind: 'token-exchange',
    description:
      "Exchanges an App Block token for a short-lived Civitai access token that reads the app's stored documents for its viewer, so a relay can read the registry's private document streams on the viewer's behalf. An RFC 8693 token exchange: POST /, form-encoded, with grant_type urn:ietf:params:oauth:grant-type:token-exchange, subject_token_type urn:civitai:token-type:block-token, the block token as subject_token and exactly one resource; authenticated as a confidential OAuth client (HTTP Basic or client_secret_post). Only Civitai's own allowlisted platform services may call it: the client must be allowlisted for the block exchange and registered as a relay of that resource; any other client is refused unauthorized_client. The block token must carry apps:storage, its app must be listed for the resource, and its block must be the app's one approved block. Answers JSON { access_token, issued_token_type, token_type, expires_in, scope }: an AppDataRead token for the viewer, expiring with the block token and within 15 minutes, never refreshable; a block token is exchanged once. Errors answer JSON { error, error_description }.",
    endpoint,
    parameters: {
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token_type: 'urn:civitai:token-type:block-token',
      subject_token: 'The App Block token to exchange.',
      resource: 'The registry resource the token is for; exactly one.',
      scope: 'AppDataRead, the only scope minted. AppDataRead unless given.',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token if given; nothing else.',
    },
    // No `auth`: its caller authenticates as a confidential OAuth client, which no bearer token
    // kind describes. No `api`: an OAuth token endpoint, its path names no version.
    ...(health === undefined ? {} : { health }),
  });
}

/**
 * The service registration API (`registrations.ts`, `serve.ts`): `{endpoint}/services/{urn}`. The
 * text describes what those routes do, so a change to them changes this body too.
 */
export function registrationEntity(endpoint: string): Entity {
  return entity(REGISTRATION_URN, SERVICE_SCHEMA, {
    name: 'Service registration',
    kind: 'registration',
    description:
      "Registers a platform service's own service@v1 entity on this registry, under a lease the service keeps alive. Only Civitai's own allowlisted platform services may call it, each for the URNs and endpoint hosts it is allowed; the platform's own services cannot be claimed. Authorization: Bearer, a Civitai OAuth access token the service holds as itself (no user) for this registry, with the ServiceRegistrant role. PUT /services/{urn}, body a service@v1 entity body (JSON, at most 8 KiB; its endpoint and health URL https, with no credentials, query or fragment), registers or updates it: 201 for a new registration, 200 for an update, answering JSON { urn, leaseId, leaseExpiresAt, heartbeatSeconds, ttlSeconds }. POST /services/{urn}/heartbeat, body { leaseId }, renews the lease, answering { leaseExpiresAt }; send one every heartbeatSeconds, with up to 20% jitter, and at most one per 10 seconds; 404 means the registration or lease is gone, and the service must register again. DELETE /services/{urn} removes it (204); it leaves the stream on the next poll. A registration whose lease is not renewed within ttlSeconds leaves the stream. Errors answer JSON { error, message }: 401 without a valid token, 403 for a client, URN or endpoint host not allowed, 409 for a URN another client holds, 413 for a body over the limit, 422 for an invalid body, 429 over a rate limit or registration cap (Retry-After when waiting helps).",
    endpoint,
    parameters: {
      urn: 'Path: the URN of the service entity, urn:apps.civitai.com:service/{name}@{major}; percent-encoded or not.',
      leaseId: 'Heartbeat body: the leaseId the registration answered.',
    },
    auth: { required: true, scheme: 'bearer', tokens: ['oauth'] },
    ...pathApi(endpoint),
  });
}

/**
 * `REGISTRY_ADAPTER_REGISTRATION_URL`, the registration API's public endpoint
 * ({@link parseServiceUrl}): https only, so it stays unset until a public route to the API exists.
 */
export const parseRegistrationUrl = (raw: string | undefined): string | undefined =>
  parseServiceUrl('REGISTRY_ADAPTER_REGISTRATION_URL', raw);

/**
 * The hub's token endpoint, to advertise the block token exchange at, from its issuer
 * (`AUTH_JWT_ISSUER`, which the adapter already reads to verify hub tokens): the hub serves its
 * token endpoint at `{issuer}/api/auth/oauth/token` (`apps/auth/src/lib/server/oauth/discovery.ts`).
 * Undefined, so nothing is published, when the issuer is unset or is not an `https:` URL without
 * credentials, query or fragment: the issuer is the verifier's setting first, so an issuer this
 * cannot advertise never stops the adapter.
 */
export function blockTokenExchangeEndpoint(issuer: string | undefined): string | undefined {
  if (issuer === undefined || issuer.trim() === '') return undefined;
  const checked = checkServiceUrl(issuer.trim());
  if (!checked.ok) return undefined;
  const { url } = checked;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${HUB_TOKEN_PATH}`;
}

/**
 * The one rule for a published service endpoint ({@link parseServiceUrl} throws on a refusal,
 * {@link blockTokenExchangeEndpoint} publishes nothing): an absolute `https:` URL with no
 * credentials, query or fragment. A refusal's `reason` follows the variable's name in a message.
 */
export function checkServiceUrl(
  raw: string
): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: `is not a URL: ${JSON.stringify(raw)}` };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: `must be an https: URL, got ${url.protocol}` };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'must not carry credentials' };
  }
  if (url.search !== '' || url.hash !== '' || /[?#]/.test(url.href)) {
    return { ok: false, reason: 'must not carry a query string or fragment' };
  }
  return { ok: true, url };
}

/**
 * A service endpoint read from the environment variable `variable` (`raw` is its value), to
 * publish: normalized (the URL parser's `href`: surrounding whitespace dropped, host lower-cased),
 * or undefined when it is unset or empty (nothing is published). Anything else must be an absolute
 * `https:` URL with no credentials, query or fragment (a consumer appends its own path or query to
 * the endpoint); otherwise this throws, naming `variable`, so a misconfigured adapter refuses to
 * start rather than advertise an endpoint a browser app cannot call.
 */
export function parseServiceUrl(variable: string, raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  const checked = checkServiceUrl(raw);
  if (!checked.ok) throw new Error(`${variable} ${checked.reason}`);
  return checked.url.href;
}

/** `REGISTRY_ADAPTER_APP_SEARCH_URL`, the app search endpoint ({@link parseServiceUrl}). */
export const parseAppSearchUrl = (raw: string | undefined): string | undefined =>
  parseServiceUrl('REGISTRY_ADAPTER_APP_SEARCH_URL', raw);

/** `REGISTRY_ADAPTER_APP_DATA_URL`, the app data endpoint ({@link parseServiceUrl}). */
export const parseAppDataUrl = (raw: string | undefined): string | undefined =>
  parseServiceUrl('REGISTRY_ADAPTER_APP_DATA_URL', raw);

/**
 * The service endpoint options of {@link buildEntities}, from the adapter's environment: the site
 * origin (`NEXT_PUBLIC_BASE_URL`), the app search and app data endpoints (which throw when
 * unusable) and the hub's block token exchange (from `AUTH_JWT_ISSUER`, never throwing).
 */
export function entityOptionsFromEnv(env: Readonly<Record<string, string | undefined>>): {
  baseUrl: string;
  appSearchUrl?: string;
  appDataUrl?: string;
  blockTokenExchangeUrl?: string;
} {
  return {
    baseUrl: (env.NEXT_PUBLIC_BASE_URL || 'https://civitai.com').replace(/\/$/, ''),
    appSearchUrl: parseAppSearchUrl(env.REGISTRY_ADAPTER_APP_SEARCH_URL),
    appDataUrl: parseAppDataUrl(env.REGISTRY_ADAPTER_APP_DATA_URL),
    blockTokenExchangeUrl: blockTokenExchangeEndpoint(env.AUTH_JWT_ISSUER),
  };
}

/**
 * The URN, or null when a segment is out of bounds (the store does not bound every name the
 * URN grammar does). One bad row then drops only its own entity, never the whole catalog.
 */
function urnOrSkip(ref: UrnRef, onSkip: (reason: string) => void): string | null {
  try {
    return registryUrn(ref);
  } catch (err) {
    onSkip(err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * `features` is the platform's live switch: a collection's schema entities, and its entry in a
 * release's `collections`, are published only while it is exported ({@link exportedCollections},
 * the rule the document streams use). With `registryExport` off, no collection schema is.
 *
 * The runtime record and the site's own app APIs (catalog, storage, workflows, submit) are
 * published always, at `baseUrl`. `appSearchUrl` is the public app search endpoint; the app search
 * service entity is published only when it is set ({@link appSearchEntity}). `appDataUrl` likewise,
 * for the app data service ({@link appDataEntity}), and `blockTokenExchangeUrl` for the hub's block
 * token exchange ({@link blockTokenExchangeEntity}, {@link blockTokenExchangeEndpoint}).
 *
 * `listings` switches the listing stream on: the listing schema's document, and a listing entity
 * for each app entity whose catalog row carries its store fields ({@link listingBody}).
 */
export function buildEntities(
  apps: readonly CatalogApp[] & { listingsFailed?: true },
  opts: {
    baseUrl: string;
    appSearchUrl?: string;
    appDataUrl?: string;
    blockTokenExchangeUrl?: string;
    /** The registration API's endpoint ({@link registrationEntity}); set only while it is on. */
    registrationUrl?: string;
    onSkip?: (reason: string) => void;
    features?: Readonly<Record<AppStorageFeature, boolean>>;
    listings?: boolean;
  }
): EntitySets {
  const onSkip = opts.onSkip ?? (() => undefined);
  const features = opts.features ?? APP_STORAGE_ENABLED_FEATURES;
  const listings = opts.listings === true;
  const sets: EntitySets = new Map(servedSchemas({ listings }).map((s) => [s, [] as Entity[]]));
  // The listing read failed: the listing stream is unavailable, and no listing is built from it.
  const listingsFailed = listings && apps.listingsFailed === true;
  if (listingsFailed) sets.unavailable = new Set([STORE_LISTING_SCHEMA]);
  const add = (schema: string, e: Entity) => sets.get(schema)!.push(e);
  // A schema entity: on the schema stream, claiming the root.
  const addSchema = (urn: string, body: unknown) =>
    add(JSON_SCHEMA_DIALECT, entity(urn, JSON_SCHEMA_DIALECT, body));
  // The schemas the entities below claim, published by this source whatever the catalog holds.
  for (const doc of ENTITY_SCHEMA_DOCUMENTS) addSchema(doc.$id as string, doc);
  if (listings) addSchema(STORE_LISTING_SCHEMA, STORE_LISTING_SCHEMA_DOCUMENT);
  add(SERVICE_SCHEMA, runtimeEntity(opts.baseUrl));
  add(SERVICE_SCHEMA, appCatalogEntity(opts.baseUrl));
  add(SERVICE_SCHEMA, appStorageEntity(opts.baseUrl));
  add(SERVICE_SCHEMA, appWorkflowsEntity(opts.baseUrl));
  add(SERVICE_SCHEMA, appSubmitEntity(opts.baseUrl));
  if (opts.appSearchUrl) add(SERVICE_SCHEMA, appSearchEntity(opts.appSearchUrl));
  if (opts.appDataUrl) add(SERVICE_SCHEMA, appDataEntity(opts.appDataUrl));
  if (opts.blockTokenExchangeUrl) {
    add(SERVICE_SCHEMA, blockTokenExchangeEntity(opts.blockTokenExchangeUrl));
  }
  if (opts.registrationUrl) add(SERVICE_SCHEMA, registrationEntity(opts.registrationUrl));

  for (const app of apps) {
    const { listing, block } = app;
    const slug = block?.blockId ?? listing.slug;
    // Every other URN of the app embeds its slug, so an app whose own URN cannot be built is
    // skipped whole.
    const appUrn = urnOrSkip({ kind: 'app', slug }, (reason) => onSkip(`app skipped: ${reason}`));
    if (appUrn === null) continue;
    // Releases and schemas are published only while the block itself is approved, as the store
    // requires for storage; the listing alone decides whether the app entity is published.
    const publishable = block !== null && block.status === 'approved';

    const derivation = publishable
      ? deriveCollectionMajors(manifestHistoryAsOf(app.approved, enforcedManifestOfBlock(block)))
      : null;

    const exported = publishable
      ? exportedCollections(block.manifest, features)
      : new Set<string>();
    const releases = new Map<string, Entity>();
    if (publishable && derivation) {
      // A release reviewed AFTER the block's revision is outside the history as of it. That is not
      // only a read race: a backfilled release (`backfillPublishRequest`) is approved with
      // `reviewedAt = now()` and never writes the block row, so it stays outside until something
      // else does. It is still a release, published as it was before the cut: its collections come
      // from the uncut history, derived only when such a release exists. The schemas and streams
      // keep the cut derivation.
      let uncut: MajorDerivation | null = null;
      const collectionMajorsOf = (id: string): ReadonlyMap<string, number> =>
        derivation.stepMajors.get(id) ??
        (uncut ??= deriveCollectionMajors(
          manifestHistory(app.approved, block.manifest)
        )).stepMajors.get(id) ??
        new Map<string, number>();
      for (const r of app.approved) {
        const skipRelease = (reason: string) =>
          onSkip(`release ${r.id} of ${slug} skipped: ${reason}`);
        const urn = urnOrSkip({ kind: 'release', slug, version: r.version }, skipRelease);
        if (urn === null) continue;
        const collectionUrns = [...collectionMajorsOf(r.id)]
          .filter(([collection]) => exported.has(collection))
          .map(([collection, major]) => [
            collection,
            urnOrSkip({ kind: 'collection-schema', slug, collection, major }, skipRelease),
          ]);
        if (collectionUrns.some(([, u]) => u === null)) continue;
        const collections = Object.fromEntries(collectionUrns);
        // A version approved twice: the later review is the release.
        releases.set(
          urn,
          entity(
            urn,
            APP_RELEASE_SCHEMA,
            releaseBody({
              release: { ...r, slug },
              runtimeUrn: RUNTIME_URN,
              sourceRepoUrl: listing.sourceRepoUrl,
              collections,
            })
          )
        );
      }
      for (const doc of collectionSchemaDocuments(slug, derivation, exported)) {
        addSchema(doc.urn, doc.body);
      }
    }
    for (const e of releases.values()) add(APP_RELEASE_SCHEMA, e);

    // Not logged again: an unbuildable head version was already skipped, and logged, as a release.
    const headUrn = block
      ? urnOrSkip({ kind: 'release', slug, version: block.version }, () => undefined)
      : null;
    const currentRelease = headUrn !== null && releases.has(headUrn) ? headUrn : null;
    const forkOf = listing.forkOf
      ? urnOrSkip({ kind: 'app', slug: listing.forkOf }, (reason) =>
          onSkip(`forkOf of ${slug} dropped: ${reason}`)
        )
      : null;
    add(
      APP_SCHEMA,
      entity(appUrn, APP_SCHEMA, {
        slug,
        name: listing.name,
        kind: listing.kind,
        contentRating: appContentRating(app),
        // The listing's own rating, which the store's database search filters on
        // (`listingMatureFilter`): app-index-go's /search filters on it too, not on the block
        // fallback `contentRating` takes.
        listingContentRating: listing.contentRating,
        tagline: listing.tagline,
        category: listing.category,
        iconUrl: listing.iconUrl,
        creator: listing.creatorUsername,
        ...(listing.kind === 'onsite' ? { runtime: RUNTIME_URN } : {}),
        ...(listing.kind === 'offsite' ? { externalUrl: listing.externalUrl } : {}),
        ...(currentRelease ? { release: currentRelease } : {}),
        ...(forkOf ? { forkOf } : {}),
      })
    );

    if (!listings || listingsFailed) continue;
    if (!listing.store) {
      onSkip(`listing of ${slug} skipped: no store fields were read`);
      continue;
    }
    const listingUrn = urnOrSkip({ kind: 'store-listing', slug }, (reason) =>
      onSkip(`listing of ${slug} skipped: ${reason}`)
    );
    if (listingUrn !== null) {
      add(
        STORE_LISTING_SCHEMA,
        entity(listingUrn, STORE_LISTING_SCHEMA, listingBody(app, appUrn, listing.store))
      );
    }
  }
  return sets;
}

/** A store-listing entity's body, as `STORE_LISTING_SCHEMA_DOCUMENT` (`schemas.ts`) describes it. */
export function listingBody(
  app: Pick<CatalogApp, 'listing' | 'block'>,
  appUrn: string,
  store: ListingStoreFields
): Record<string, unknown> {
  const { listing } = app;
  return {
    app: appUrn,
    id: store.id,
    slug: app.block?.blockId ?? listing.slug,
    name: listing.name,
    kind: listing.kind,
    contentRating: appContentRating(app),
    // The listing's own rating: the store gates on the listing column alone (`listingMatureFilter`,
    // `listingMediaCeiling`), never on the block fallback `appContentRating` takes.
    listingContentRating: listing.contentRating,
    tagline: listing.tagline,
    category: listing.category,
    description: store.description,
    iconUrl: listing.iconUrl,
    media: store.media.map((m) => ({ ...m })),
    creator: store.creator
      ? { id: store.creator.id, username: store.creator.username, image: store.creator.image }
      : null,
    isBeta: store.isBeta,
    isOfficial: store.isOfficial,
    ...(listing.kind === 'onsite'
      ? {
          appBlockId: store.appBlockId,
          hasPage: store.hasPage,
          ...(store.liveUrl ? { liveUrl: store.liveUrl } : {}),
        }
      : { externalUrl: listing.externalUrl, connectClientId: store.connectClientId }),
    stats: {
      recommendedCount: store.recommend.recommendedCount,
      notRecommendedCount: store.recommend.notRecommendedCount,
      recommendPct: store.recommend.recommendPct,
      reviewCount: store.reviewCount,
      openCount: listing.kind === 'onsite' ? store.openCount : null,
      installCount: store.installCount,
    },
    createdAt: store.createdAt,
    updatedAt: store.updatedAt,
    // The public detail's fields (`ListingDetail`), as an anonymous viewer reads them.
    serialId: store.serialId,
    collaborators: store.collaborators.map((c) => ({
      id: c.id,
      username: c.username,
      image: c.image,
    })),
    sourceRepoUrl: listing.sourceRepoUrl,
    issueTrackerUrl: store.issueTrackerUrl,
    actionsRunSource: store.actionsRunSource
      ? {
          repository: store.actionsRunSource.repository,
          tag: store.actionsRunSource.tag,
          sha: store.actionsRunSource.sha,
        }
      : null,
    scopes: [...store.scopes],
    connectScopes: [...store.connectScopes],
    betaMessage: store.betaMessage,
    forkable: store.forkable,
    forkOf: store.forkOf ? { slug: store.forkOf.slug } : null,
    // The sub-listing cards the store grid shows beside this listing (`ListingSubListingItem`).
    subListings: store.subListings.map((item) => ({
      id: item.id,
      title: item.title,
      tagline: item.tagline,
      contentRating: item.contentRating,
      cardContentRating: item.cardContentRating,
      author: { id: item.author.id, username: item.author.username, image: item.author.image },
      sortTime: item.sortTime,
      runHref: item.runHref,
      external: item.external,
      image: item.image
        ? { url: item.image.url, nsfwLevel: item.image.nsfwLevel, rating: item.image.rating }
        : null,
    })),
    // How many more items the grid shows than `subListings` carries (the cap, `capSubListings`).
    subListingsOmitted: store.subListingsOmitted,
  };
}

/**
 * The registered service entities of one read of the registration store (`registrations.ts`):
 * the live ones, and a `key` that is equal for two reads exactly when their entities are.
 */
export type RegisteredServices = { entities: readonly Entity[]; key: string };

/**
 * `sets` with the registered service entities on the `service` stream: one whose URN an env-built
 * entity has REPLACES it in place (a service moving from its env setting to registering itself, a
 * byte-identical body being no change at all), and the rest follow. `isReserved` URNs (the
 * platform's own) are never taken from the registrations, whatever the store holds. A new map;
 * `sets` is never changed.
 */
export function withRegisteredServices(
  sets: EntitySets,
  registered: readonly Entity[],
  isReserved: (urn: string) => boolean
): EntitySets {
  const byUrn = new Map<string, Entity>();
  for (const e of registered) if (!isReserved(e.urn) && !byUrn.has(e.urn)) byUrn.set(e.urn, e);
  const out: EntitySets = new Map(sets);
  if (sets.unavailable) out.unavailable = sets.unavailable;
  if (byUrn.size === 0) return out;
  const merged = (sets.get(SERVICE_SCHEMA) ?? []).map((e) => {
    const replacement = byUrn.get(e.urn);
    if (!replacement) return e;
    byUrn.delete(e.urn);
    return replacement;
  });
  out.set(SERVICE_SCHEMA, [...merged, ...byUrn.values()]);
  return out;
}

/** `sets` with the `service` stream unavailable: its registrations could not be read. */
function serviceUnavailable(sets: EntitySets): EntitySets {
  const out: EntitySets = new Map(sets);
  out.unavailable = new Set([...(sets.unavailable ?? []), SERVICE_SCHEMA]);
  return out;
}

/**
 * {@link buildEntities} once per catalog read: while `readApps` returns the same apps (a shared
 * read, `sharedRead` in `cursor.ts`), every call returns the same sets, so the polls of every
 * subscription share one build and one narrowing per audience (`createReadableMemo`). Only the
 * latest build is held.
 *
 * `sign`, when given, signs each build once (`createEntitySigner` in `signing.ts`, which never
 * rejects); calls during the signing wait for it rather than sign again.
 *
 * `registered`, when given (registration on, `registrations.ts`), is read on every call too, and
 * its live entities join the `service` stream ({@link withRegisteredServices}) before signing, so
 * a registered entity is signed exactly as an env-built one. The build is shared while both the
 * apps and the registrations' `key` are unchanged. A registration read that FAILS makes the
 * `service` stream unavailable for that read (`EntitySets.unavailable`, so its subscriptions end
 * `unavailable`), never empty: an empty set would send every registered service as a delete.
 */
export function buildEntitiesPerRead(
  readApps: () => Promise<readonly CatalogApp[]>,
  opts: Parameters<typeof buildEntities>[1],
  sign?: (sets: EntitySets) => Promise<EntitySets>,
  registered?: {
    read: () => Promise<RegisteredServices>;
    isReserved: (urn: string) => boolean;
    onError?: (err: unknown) => void;
  }
): () => Promise<EntitySets> {
  let last: {
    apps: readonly CatalogApp[];
    key: string | null;
    sets: Promise<EntitySets>;
  } | null = null;
  return async () => {
    const apps = await readApps();
    let services: RegisteredServices | null = null;
    // null: no registration read (registration off), or a failed one (marked `unavailable`).
    let key: string | null = null;
    if (registered) {
      try {
        services = await registered.read();
        key = `ok\n${services.key}`;
      } catch (err) {
        registered.onError?.(err);
        key = 'failed';
      }
    }
    if (last?.apps !== apps || last.key !== key) {
      let built = buildEntities(apps, opts);
      if (registered) {
        built = services
          ? withRegisteredServices(built, services.entities, registered.isReserved)
          : serviceUnavailable(built);
      }
      last = { apps, key, sets: sign ? sign(built).catch(() => built) : Promise.resolve(built) };
    }
    return last.sets;
  };
}

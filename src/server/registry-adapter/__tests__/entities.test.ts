import { describe, expect, it } from 'vitest';
import type { CatalogApp } from '~/server/registry-adapter/entities';
import {
  blockTokenExchangeEndpoint,
  buildEntities,
  entityOptionsFromEnv,
  parseAppDataUrl,
  parseAppSearchUrl,
  parseServiceUrl,
} from '~/server/registry-adapter/entities';
import { APP_STORAGE_ENABLED_FEATURES } from '~/shared/constants/block-storage.constants';

// The schema stream: the root, JSON Schema 2020-12's own meta-schema.
const SCHEMA = 'https://json-schema.org/draft/2020-12/schema';
const APP = 'urn:schema:apps.civitai.com:app@v1';
const RELEASE = 'urn:schema:apps.civitai.com:app-release@v1';
const SERVICE = 'urn:schema:apps.civitai.com:service@v1';
/** The schema entities this source publishes for its own entities, whatever the catalog holds. */
const OWN_SCHEMAS = [APP, RELEASE, SERVICE];

// `cards` is exported (shared, `registry: "public"`); `drafts` never is (private, no opt-in).
const cards = (maximum: number) => ({
  storage: {
    collections: {
      cards: {
        visibility: 'shared',
        write: 'own',
        registry: 'public',
        schema: { type: 'object', properties: { stars: { type: 'integer', maximum } } },
      },
      drafts: {
        visibility: 'private',
        schema: { type: 'object', properties: { body: { type: 'string' } } },
      },
    },
  },
});

const SWITCH_ON = { ...APP_STORAGE_ENABLED_FEATURES, registryExport: true };
const ON = { baseUrl: 'https://site.example', features: SWITCH_ON };

const listing = (over: Partial<CatalogApp['listing']>): CatalogApp['listing'] => ({
  slug: 'orbit-notes',
  kind: 'onsite',
  name: 'Orbit Notes',
  tagline: 'Notes in orbit',
  category: 'productivity-q',
  contentRating: 'x',
  iconUrl: 'https://img.example/orbit.png',
  creatorUsername: 'maker-k',
  externalUrl: null,
  sourceRepoUrl: null,
  forkOf: null,
  ...over,
});

const release = (id: string, version: string, maximum: number) => ({
  id,
  version,
  manifest: { blockId: 'orbit-notes', version, ...cards(maximum) },
  bundleSha256: null,
  commitSha: null,
  sourceCommit: null,
  reviewedAt: null,
});

const ORBIT: CatalogApp = {
  listing: listing({}),
  block: {
    id: 'ab_orbit',
    blockId: 'orbit-notes',
    version: '1.1.0',
    status: 'approved',
    contentRating: 'r',
    manifest: { blockId: 'orbit-notes', version: '1.1.0', ...cards(20) },
  },
  approved: [release('pubreq_1', '1.0.0', 10), release('pubreq_2', '1.1.0', 20)],
};

const TIDE: CatalogApp = {
  listing: listing({
    slug: 'tide-log',
    kind: 'offsite',
    name: 'Tide Log',
    contentRating: null,
    externalUrl: 'https://tide.example',
  }),
  block: null,
  approved: [],
};

const SUSPENDED: CatalogApp = {
  ...ORBIT,
  listing: listing({ slug: 'hush-board', name: 'Hush Board', contentRating: null }),
  block: { ...ORBIT.block!, id: 'ab_hush', blockId: 'hush-board', status: 'suspended' },
};

const urns = (sets: ReturnType<typeof buildEntities>, schema: string) =>
  (sets.get(schema) ?? []).map((e) => e.urn);

/** The service entity `urn` of one build; fails the test when it is not there. */
const serviceOf = (sets: ReturnType<typeof buildEntities>, urn: string) => {
  const found = (sets.get(SERVICE) ?? []).find((e) => e.urn === urn);
  if (!found) throw new Error(`no service ${urn}`);
  return found;
};

const RUNTIME_URN = 'urn:apps.civitai.com:runtime/iframe@1';
const CATALOG_URN = 'urn:apps.civitai.com:service/app-catalog@1';
const STORAGE_URN = 'urn:apps.civitai.com:service/app-storage@1';
const WORKFLOWS_URN = 'urn:apps.civitai.com:service/app-workflows@1';
const SUBMIT_URN = 'urn:apps.civitai.com:service/app-submit@1';
const SEARCH_URN = 'urn:apps.civitai.com:service/app-search@1';
const DATA_URN = 'urn:apps.civitai.com:service/app-data@1';
const EXCHANGE_URN = 'urn:apps.civitai.com:service/block-token-exchange@1';
/** The services every build publishes, from the site's base URL alone. */
const STATIC_SERVICES = [RUNTIME_URN, CATALOG_URN, STORAGE_URN, WORKFLOWS_URN, SUBMIT_URN];

describe('buildEntities', () => {
  const sets = buildEntities([ORBIT, TIDE, SUSPENDED], ON);

  it('one app entity per listed app, whatever its rating', () => {
    expect(urns(sets, APP)).toEqual([
      'urn:apps.civitai.com:app/orbit-notes',
      'urn:apps.civitai.com:app/tide-log',
      'urn:apps.civitai.com:app/hush-board',
    ]);
  });

  it('releases and schemas only for an approved block', () => {
    expect(urns(sets, RELEASE)).toEqual([
      'urn:apps.civitai.com:app/orbit-notes@1.0.0',
      'urn:apps.civitai.com:app/orbit-notes@1.1.0',
    ]);
    expect(urns(sets, SCHEMA)).toEqual([
      ...OWN_SCHEMAS,
      'urn:schema:apps.civitai.com:orbit-notes/cards@v1',
      'urn:schema:apps.civitai.com:orbit-notes/cards@v2',
    ]);
  });

  it('🔴 a collection that is not exported publishes no schema and is in no release', () => {
    // `drafts` is declared by every manifest but never opted in: before, its schema (field names
    // and constraints) was published and every release listed it.
    expect(urns(sets, SCHEMA).filter((u) => u.includes('/drafts@'))).toEqual([]);
    for (const e of sets.get(RELEASE) ?? []) {
      expect(Object.keys((e.body as { collections: object }).collections)).toEqual(['cards']);
    }
  });

  it('🔴 with the registryExport switch off (the default), no collection schema is published', () => {
    const off = buildEntities([ORBIT], { baseUrl: 'https://site.example' });
    expect(urns(off, SCHEMA)).toEqual(OWN_SCHEMAS);
    // A release with nothing exported carries no `collections` at all.
    expect(
      (off.get(RELEASE) ?? []).map((e) => Object.hasOwn(e.body as object, 'collections'))
    ).toEqual([false, false]);
    // The releases themselves are still published.
    expect(urns(off, RELEASE)).toEqual([
      'urn:apps.civitai.com:app/orbit-notes@1.0.0',
      'urn:apps.civitai.com:app/orbit-notes@1.1.0',
    ]);
  });

  it('each release names the major it declared each collection under', () => {
    expect(
      (sets.get(RELEASE) ?? []).map((e) => (e.body as { collections: unknown }).collections)
    ).toEqual([
      { cards: 'urn:schema:apps.civitai.com:orbit-notes/cards@v1' },
      { cards: 'urn:schema:apps.civitai.com:orbit-notes/cards@v2' },
    ]);
  });

  it('the app body', () => {
    const orbit = (sets.get(APP) ?? []).find(
      (e) => e.urn === 'urn:apps.civitai.com:app/orbit-notes'
    );
    expect(orbit?.body).toEqual({
      slug: 'orbit-notes',
      name: 'Orbit Notes',
      kind: 'onsite',
      contentRating: 'x',
      listingContentRating: 'x',
      tagline: 'Notes in orbit',
      category: 'productivity-q',
      iconUrl: 'https://img.example/orbit.png',
      creator: 'maker-k',
      runtime: 'urn:apps.civitai.com:runtime/iframe@1',
      release: 'urn:apps.civitai.com:app/orbit-notes@1.1.0',
    });
  });

  it('contentRating falls back to the block, and is present (null) on an off-site app without one', () => {
    const body = (urn: string) =>
      (sets.get(APP) ?? []).find((e) => e.urn === urn)?.body as Record<string, unknown>;
    expect(body('urn:apps.civitai.com:app/hush-board').contentRating).toBe('r');
    expect(Object.hasOwn(body('urn:apps.civitai.com:app/tide-log'), 'contentRating')).toBe(true);
    expect(body('urn:apps.civitai.com:app/tide-log').contentRating).toBeNull();
    expect(body('urn:apps.civitai.com:app/tide-log').externalUrl).toBe('https://tide.example');
  });

  it("🔴 listingContentRating is the listing's own rating, null (present) when the listing has none, never the block's", () => {
    const body = (urn: string) =>
      (sets.get(APP) ?? []).find((e) => e.urn === urn)?.body as Record<string, unknown>;
    // hush-board: no listing rating, block rated r. contentRating falls back to the block; the
    // listing's rating, which the store's search filters on, stays null.
    const hush = body('urn:apps.civitai.com:app/hush-board');
    expect(hush.contentRating).toBe('r');
    expect(Object.hasOwn(hush, 'listingContentRating')).toBe(true);
    expect(hush.listingContentRating).toBeNull();
    // A listing rating the adapter does not know is sent as it is, while contentRating falls back.
    const unknown = buildEntities(
      [{ ...ORBIT, listing: listing({ slug: 'pg-dash', contentRating: 'pg-13' }) }],
      ON
    );
    const pgDash = (unknown.get(APP) ?? [])[0].body as Record<string, unknown>;
    expect(pgDash.contentRating).toBe('r');
    expect(pgDash.listingContentRating).toBe('pg-13');
  });

  it('🔴 forkOf is the parent app URN when the catalog read named a parent, and absent otherwise', () => {
    const forked = buildEntities(
      [
        { ...TIDE, listing: listing({ ...TIDE.listing, slug: 'kelp-fork', forkOf: 'tide-log' }) },
        { ...TIDE, listing: listing({ ...TIDE.listing, slug: 'reef-fork', forkOf: null }) },
      ],
      { baseUrl: 'https://site.example' }
    );
    const body = (urn: string) =>
      (forked.get(APP) ?? []).find((e) => e.urn === urn)?.body as Record<string, unknown>;
    expect(body('urn:apps.civitai.com:app/kelp-fork').forkOf).toBe(
      'urn:apps.civitai.com:app/tide-log'
    );
    expect(Object.hasOwn(body('urn:apps.civitai.com:app/reef-fork'), 'forkOf')).toBe(false);
  });

  it('🔴 a URN segment out of bounds skips only its own entity, never the catalog', () => {
    // The store bounds none of these the way the URN grammar does: before, the first one threw
    // out of buildEntities and every app and release in the catalog went unserved.
    const LONG_VERSION = `1.2.0-${'a'.repeat(70)}`;
    const LONG_SLUG = 'a'.repeat(70);
    const skipped: string[] = [];
    const out = buildEntities(
      [
        {
          ...ORBIT,
          block: { ...ORBIT.block!, version: LONG_VERSION },
          approved: [...ORBIT.approved, release('pubreq_3', LONG_VERSION, 20)],
        },
        { ...TIDE, listing: listing({ ...TIDE.listing, slug: LONG_SLUG }) },
        { ...TIDE, listing: listing({ ...TIDE.listing, slug: 'kelp-fork', forkOf: LONG_SLUG }) },
        TIDE,
      ],
      { baseUrl: 'https://site.example', onSkip: (reason) => skipped.push(reason) }
    );
    expect(urns(out, APP)).toEqual([
      'urn:apps.civitai.com:app/orbit-notes',
      'urn:apps.civitai.com:app/kelp-fork',
      'urn:apps.civitai.com:app/tide-log',
    ]);
    expect(urns(out, RELEASE)).toEqual([
      'urn:apps.civitai.com:app/orbit-notes@1.0.0',
      'urn:apps.civitai.com:app/orbit-notes@1.1.0',
    ]);
    const body = (urn: string) =>
      (out.get(APP) ?? []).find((e) => e.urn === urn)?.body as Record<string, unknown>;
    // The head version was the skipped release, so the app names no current release.
    expect(Object.hasOwn(body('urn:apps.civitai.com:app/orbit-notes'), 'release')).toBe(false);
    expect(Object.hasOwn(body('urn:apps.civitai.com:app/kelp-fork'), 'forkOf')).toBe(false);
    expect(skipped).toHaveLength(3);
    expect(skipped[0]).toMatch(/^release pubreq_3 of orbit-notes skipped: .*invalid version/);
    expect(skipped[1]).toMatch(/^app skipped: .*invalid slug/);
    expect(skipped[2]).toMatch(/^forkOf of kelp-fork dropped: .*invalid slug/);
  });

  it('🔴 the static services: the runtime record and the site app APIs, all at the base URL', () => {
    expect(urns(sets, SERVICE)).toEqual([
      'urn:apps.civitai.com:runtime/iframe@1',
      'urn:apps.civitai.com:service/app-catalog@1',
      'urn:apps.civitai.com:service/app-storage@1',
      'urn:apps.civitai.com:service/app-workflows@1',
      'urn:apps.civitai.com:service/app-submit@1',
    ]);
    for (const e of sets.get(SERVICE) ?? []) expect(e.schemas).toEqual([SERVICE]);
    expect(serviceOf(sets, RUNTIME_URN).body).toEqual(
      expect.objectContaining({
        kind: 'app-runtime',
        reads: RELEASE,
        endpoint: 'https://site.example/apps',
        parameters: {
          namespace: 'apps.civitai.com',
          launch: 'https://site.example/apps/run/{slug}',
          submit: 'https://site.example/apps/submit',
        },
      })
    );
  });

  // The whole body of each: a consumer (and its model) reads this text to decide how to call it.
  it('the app catalog service', () => {
    expect(serviceOf(sets, CATALOG_URN).body).toEqual({
      name: 'App catalog',
      kind: 'catalog',
      description:
        "Lists and reads the Civitai apps published in the store, as the site's app store shows them. Authorization is optional: Bearer, a Civitai API key or OAuth access token, reads at the caller's own browsing level; without one (or with an invalid one) the caller reads the public catalog at PG only. An app whose content rating is outside the caller's browsing level is not listed, and a mature app only on civitai.red. GET / lists apps, answering JSON { items, metadata: { nextCursor, nextPage } }; GET /{slug} answers one app's detail (its card fields, gallery and the actions its manifest declares), or 404 when it is not published or the caller may not see it. Rate limited per caller; every error answers JSON { error, message, code }.",
      reads: APP,
      endpoint: 'https://site.example/api/v1/apps',
      parameters: {
        slug: 'Path, GET /{slug} only: the app.',
        kind: 'List only: all, onsite or offsite. all unless given.',
        category: 'List only: only apps of this store category.',
        sort: 'List only: top-rated, popular, newest or name. top-rated unless given.',
        limit: 'List only: apps per page, 1 to 50. 20 unless given.',
        cursor: "List only: the previous page's metadata.nextCursor.",
      },
      auth: {
        required: false,
        scheme: 'bearer',
        tokens: ['api-key', 'oauth'],
      },
      api: { version: 'v1' },
    });
  });

  it('the app storage service (no reads: its documents are of each app’s own schemas)', () => {
    expect(serviceOf(sets, STORAGE_URN).body).toEqual({
      name: 'App storage',
      kind: 'data',
      description:
        "Reads and writes a Civitai app's documents in the site's own document store on civitai.com: the signed-in viewer's own documents, and the app's shared collections, in the storage collections its approved manifest declares. This is the store an App Block running on civitai.com reads and writes directly with its block token; the app data service (service/app-data@1) is a separate service in front of the same store, for app clients outside the site and for the apps the site moves to it. Authorization: Bearer, an App Block token or a Civitai OAuth access token of the app's own OAuth client, carrying the app's apps:storage scope; writing a document into a shared collection that viewers author also needs the viewer's grant of apps:storage:publish. GET / answers the app's declared collections and its storage limits; GET /{collection} lists documents, answering JSON { items, nextCursor }; POST /{collection} creates one; POST /_get/{collection} reads up to 100 by key, body { keys }; GET, PUT and DELETE /{collection}/{key} read, write or delete one; GET, PUT and DELETE /{collection}/@me and /{collection}/@me/{parent} do the same for the viewer's own document of a viewer-keyed collection. A document answers as { key, data, version, createdAt, updatedAt, author }. A POST or PUT body is a JSON object. Errors answer JSON { code, message, error }; 503 storage_disabled while the store is off.",
      endpoint: 'https://site.example/api/v1/blocks/storage',
      parameters: {
        collection: "Path: a storage collection declared in the app's manifest.",
        key: 'Path: a document key, 1 to 128 of A-Z a-z 0-9 . _ : -',
        parent:
          "Path, @me/{parent} only: the parent key of a parent+viewer keyed collection, or the key after the viewer's namespace in an author keyed one.",
        from: "Any collection route: the slug of another app whose collection this app's manifest imports; the call runs in that app, as the same viewer. This app unless given.",
        keyPrefix: 'List only: only the documents whose key starts with this.',
        sort: 'List only: key, createdAt, updatedAt or a declared index, prefixed - for descending. key unless given.',
        limit: 'List only: documents per page, 1 to 100. 25 unless given.',
        cursor: "List only: the previous page's nextCursor.",
        author: "List only: me, for the viewer's own documents only.",
        'where[field]': 'List only: only the documents whose declared index field equals this.',
      },
      auth: {
        required: true,
        scheme: 'bearer',
        tokens: ['app-block', 'oauth'],
        scopes: ['apps:storage'],
      },
      api: { version: 'v1' },
    });
  });

  it('the app workflows service', () => {
    expect(serviceOf(sets, WORKFLOWS_URN).body).toEqual({
      name: 'App generation workflows',
      kind: 'orchestration',
      description:
        "Runs and tracks a Civitai app's generations on the orchestrator, spending the signed-in viewer's Buzz within the per-generation budget the app's token carries and the viewer's daily and per-app caps. Authorization: Bearer, an App Block token (not an OAuth access token) carrying the app's ai:write:budgeted scope; a signed-out viewer is refused. Every route is a POST with a JSON body: POST /estimate, body { body }, prices a workflow without running it; POST /submit, body { body, idempotencyKey }, runs it (a retry with the same idempotencyKey is never charged twice); POST /poll, body { workflowId, waitSeconds }, reads one; POST /cancel, body { workflowId }, cancels one; each answers { snapshot }. POST /query, body { cursor, limit }, lists this app's own workflows of the viewer, answering { workflows, cursor }. A workflow is readable only by the viewer it was run for and only through the app that ran it. A budget refusal answers 200 with a failed snapshot quoting the price.",
      endpoint: 'https://site.example/api/v1/blocks/workflows',
      parameters: {
        body: 'estimate and submit: the workflow to run, as the App Blocks SDK builds it.',
        idempotencyKey: 'submit only, required: 1 to 64 of A-Z a-z 0-9 _ -',
        workflowId: 'poll and cancel: the id a submit answered.',
        waitSeconds:
          'poll only: how long the read may wait for the workflow to change, at most 15. No wait unless given.',
        cursor: "query only: the previous page's cursor.",
        limit: 'query only: workflows per page, 1 to 50. 20 unless given.',
      },
      auth: {
        required: true,
        scheme: 'bearer',
        tokens: ['app-block'],
        scopes: ['ai:write:budgeted'],
      },
      api: { version: 'v1' },
    });
  });

  it('the app submit service', () => {
    expect(serviceOf(sets, SUBMIT_URN).body).toEqual({
      name: 'App submit',
      kind: 'submit',
      description:
        "Submits a Civitai app version for review, and reads the review and deploy state of the caller's own submissions; what the civitai CLI's app submit uses. Authorization: Bearer, a Civitai API key of the author, or an OAuth access token carrying the AppBlocksSubmit scope; while the site enforces API key scopes, the key must be a Full Access key or carry AppBlocksSubmit. The author must be allowed to publish apps and not banned. POST /submit-version, body { bundleBase64, sourceCommit, sourceDirty }, submits the bundle, a base64 ZIP of at most 50 MiB whose manifest names the app and version, answering JSON { publishRequestId, slug, version, status, listing }. GET /submissions answers { submissions } of the caller's own, newest first; with id, { submission }. Both are rate limited.",
      endpoint: 'https://site.example/api/v1/blocks',
      parameters: {
        bundleBase64: 'POST /submit-version, required: the app bundle, a base64 ZIP.',
        sourceCommit:
          'POST /submit-version: the 40-character git commit the bundle was built from. Unknown unless given.',
        sourceDirty:
          'POST /submit-version: true or false, whether that checkout had uncommitted changes. Unknown unless given.',
        id: 'GET /submissions: one submission, by its publishRequestId.',
        blockId: "GET /submissions: only this app's submissions, by its slug.",
      },
      auth: {
        required: true,
        scheme: 'bearer',
        tokens: ['api-key', 'oauth'],
        scopes: ['AppBlocksSubmit'],
      },
      api: { version: 'v1' },
    });
  });

  it('🔴 the static services follow the base URL: endpoint and rev move with it', () => {
    const other = buildEntities([], { baseUrl: 'https://other.example' });
    expect(
      (other.get(SERVICE) ?? []).map((e) => (e.body as { endpoint: string }).endpoint)
    ).toEqual([
      'https://other.example/apps',
      'https://other.example/api/v1/apps',
      'https://other.example/api/v1/blocks/storage',
      'https://other.example/api/v1/blocks/workflows',
      'https://other.example/api/v1/blocks',
    ]);
    // rev is the body's: the same across catalogs, different at another base URL.
    const again = buildEntities([], { baseUrl: 'https://site.example' });
    for (const urn of STATIC_SERVICES) {
      expect(serviceOf(again, urn).rev).toBe(serviceOf(sets, urn).rev);
      expect(serviceOf(other, urn).rev).not.toBe(serviceOf(sets, urn).rev);
    }
  });

  it('🔴 the block token exchange is published only with an endpoint, with its whole body', () => {
    const HUB = 'https://hub.invalid/api/auth/oauth/token';
    const out = buildEntities([ORBIT], { ...ON, blockTokenExchangeUrl: HUB });
    expect(urns(out, SERVICE)).toEqual([...STATIC_SERVICES, EXCHANGE_URN]);
    expect(urns(buildEntities([ORBIT], { ...ON, blockTokenExchangeUrl: '' }), SERVICE)).toEqual(
      STATIC_SERVICES
    );
    const exchange = serviceOf(out, EXCHANGE_URN);
    expect(exchange.schemas).toEqual([SERVICE]);
    expect(exchange.body).toEqual({
      name: 'Block token exchange',
      kind: 'token-exchange',
      description:
        "Exchanges an App Block token for a short-lived Civitai access token that reads the app's stored documents for its viewer, so a relay can read the registry's private document streams on the viewer's behalf. An RFC 8693 token exchange: POST /, form-encoded, with grant_type urn:ietf:params:oauth:grant-type:token-exchange, subject_token_type urn:civitai:token-type:block-token, the block token as subject_token and exactly one resource; authenticated as a confidential OAuth client (HTTP Basic or client_secret_post). Only Civitai's own allowlisted platform services may call it: the client must be allowlisted for the block exchange and registered as a relay of that resource; any other client is refused unauthorized_client. The block token must carry apps:storage, its app must be listed for the resource, and its block must be the app's one approved block. Answers JSON { access_token, issued_token_type, token_type, expires_in, scope }: an AppDataRead token for the viewer, expiring with the block token and within 15 minutes, never refreshable; a block token is exchanged once. Errors answer JSON { error, error_description }.",
      endpoint: HUB,
      parameters: {
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token_type: 'urn:civitai:token-type:block-token',
        subject_token: 'The App Block token to exchange.',
        resource: 'The registry resource the token is for; exactly one.',
        scope: 'AppDataRead, the only scope minted. AppDataRead unless given.',
        requested_token_type:
          'urn:ietf:params:oauth:token-type:access_token if given; nothing else.',
      },
      health: { url: 'https://hub.invalid/api/health' },
    });
  });

  it('🔴 app search is published only with an endpoint: the service set is [static..., app-search]', () => {
    const SEARCH = 'https://search.invalid/search';
    const withSearch = buildEntities([ORBIT, TIDE], { ...ON, appSearchUrl: SEARCH });
    expect(urns(withSearch, SERVICE)).toEqual([...STATIC_SERVICES, SEARCH_URN]);
    const search = serviceOf(withSearch, SEARCH_URN);
    expect(search.schemas).toEqual([SERVICE]);
    // The whole body: a consumer (and its model) reads this text to decide how to call the endpoint.
    expect(search.body).toEqual({
      name: 'App search',
      kind: 'search',
      description:
        'Finds Civitai apps by name, slug, tagline or creator: every word of q must be a prefix of a word of one of them. SFW apps only. Answers JSON: { results: [{ urn, slug, name, tagline, kind, category, rating, iconUrl, creator }] }, best match first.',
      reads: APP,
      endpoint: SEARCH,
      parameters: {
        q: "Words to look for; each must start a word of the app's name, slug, tagline or creator. Every app, by name, unless given.",
        kind: 'onsite or offsite. Both unless given.',
        category: 'Only apps of this category.',
        limit: 'How many results at most, 1 to 50. 20 unless given.',
      },
      auth: { required: false },
    });
    // The endpoint is the one given, not derived from the site's base URL.
    const other = buildEntities([], { ...ON, appSearchUrl: 'https://elsewhere.invalid/s' });
    expect(serviceOf(other, SEARCH_URN).body).toMatchObject({
      endpoint: 'https://elsewhere.invalid/s',
    });
    // rev is the body's: the same across builds (and catalogs), and moves with the endpoint.
    const again = buildEntities([], { baseUrl: 'https://site.example', appSearchUrl: SEARCH });
    expect(serviceOf(again, SEARCH_URN).rev).toBe(search.rev);
    expect(search.rev).toMatch(/^[0-9a-f]{16}$/);
    expect(serviceOf(other, SEARCH_URN).rev).not.toBe(search.rev);
  });

  it.each([
    ['absent', {}],
    ['empty', { appSearchUrl: '' }],
  ])('🔴 app search %s: no app search entity', (_name, extra) => {
    const out = buildEntities([ORBIT], { ...ON, ...extra });
    expect(urns(out, SERVICE)).toEqual(STATIC_SERVICES);
  });

  it('🔴 app data is published only with an endpoint: the service set is [static..., app-data]', () => {
    const DATA = 'https://data.invalid/data/v1';
    const withData = buildEntities([ORBIT, TIDE], { ...ON, appDataUrl: DATA });
    expect(urns(withData, SERVICE)).toEqual([...STATIC_SERVICES, DATA_URN]);
    const data = serviceOf(withData, DATA_URN);
    expect(data.schemas).toEqual([SERVICE]);
    // The whole body: a consumer (and its model) reads this text to decide how to call the API.
    expect(data.body).toEqual({
      name: 'App data',
      kind: 'data',
      description:
        "Reads and writes a Civitai app's stored records: the signed-in viewer's own data, and the app's shared collections, in the storage collections its approved manifest declares. A separate service in front of the site's document store (service/app-storage@1): it answers reads from the registry's document streams, falling back to the site's store, and forwards writes to the site. It is for app clients outside the site, an app's own OAuth client acting for its user, and for an App Block whose app the site has moved here, whose SDK is then told this service's URL instead of the site's store. Authorization: Bearer, an App Block token or a Civitai OAuth access token of the app's own OAuth client; an OAuth token's reads also need its AppDataRead scope. There is no separate write scope: the app's storage scope covers writes as well as reads. The site checks every write against the app's approved manifest: declared collections only, and in a shared collection only as its write rule allows (by default each document only by its author, and authoring one needs the viewer's grant of the app's publish scope). Paths are under the endpoint: GET /apps/{slug}/collections/{collection}/records lists records, answering JSON { source, items: [{ key, rev, version, data }] } (a shared collection's list also nextCursor); GET .../records/{key} gets one, as { item }; POST .../records creates one; PUT .../records/{key} writes one; DELETE .../records/{key} deletes one; PUT and DELETE .../records/@me or .../records/@me/{parent} write or delete the viewer's own record of a viewer-keyed collection, and GET reads it in a shared one; GET /apps/{slug}/info answers the viewer's storage usage and limits. A POST or PUT body is a JSON object.",
      endpoint: DATA,
      parameters: {
        slug: 'Path: the app whose collection is read or written.',
        collection: "Path: a storage collection declared in the app's manifest.",
        key: 'Path: a record key, 1 to 128 of A-Z a-z 0-9 . _ : -',
        parent:
          'Path, @me/{parent} only: 1 to 96 of A-Z a-z 0-9 . _ - (in a collection keyed by author, the record name its author chose: 1 to 101, : too)',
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
      auth: { required: true, scheme: 'bearer', tokens: ['app-block', 'oauth'] },
      api: { version: 'v1' },
    });
    // No `reads`: its records are of each app's own collection schemas, not one schema's.
    expect(Object.keys(data.body as object)).not.toContain('reads');
    // The endpoint is the one given, not derived from the site's base URL.
    const other = buildEntities([], { ...ON, appDataUrl: 'https://elsewhere.invalid/d/v1' });
    expect(serviceOf(other, DATA_URN).body).toMatchObject({
      endpoint: 'https://elsewhere.invalid/d/v1',
    });
    // rev is the body's: the same across builds (and catalogs), and moves with the endpoint.
    const again = buildEntities([], { baseUrl: 'https://site.example', appDataUrl: DATA });
    expect(serviceOf(again, DATA_URN).rev).toBe(data.rev);
    expect(data.rev).toMatch(/^[0-9a-f]{16}$/);
    expect(serviceOf(other, DATA_URN).rev).not.toBe(data.rev);
  });

  it.each([
    ['absent', {}],
    ['empty', { appDataUrl: '' }],
  ])('🔴 app data %s: no app data entity', (_name, extra) => {
    const out = buildEntities([ORBIT], {
      ...ON,
      appSearchUrl: 'https://search.invalid/s',
      ...extra,
    });
    expect(urns(out, SERVICE)).toEqual([...STATIC_SERVICES, SEARCH_URN]);
  });

  it('🔴 every service together, each at its own endpoint', () => {
    const out = buildEntities([ORBIT], {
      ...ON,
      appSearchUrl: 'https://search.invalid/search',
      appDataUrl: 'https://data.invalid/data/v1',
      blockTokenExchangeUrl: 'https://hub.invalid/api/auth/oauth/token',
    });
    const services = out.get(SERVICE) ?? [];
    expect(services.map((e) => [e.urn, (e.body as { endpoint: string }).endpoint])).toEqual([
      [RUNTIME_URN, 'https://site.example/apps'],
      [CATALOG_URN, 'https://site.example/api/v1/apps'],
      [STORAGE_URN, 'https://site.example/api/v1/blocks/storage'],
      [WORKFLOWS_URN, 'https://site.example/api/v1/blocks/workflows'],
      [SUBMIT_URN, 'https://site.example/api/v1/blocks'],
      [SEARCH_URN, 'https://search.invalid/search'],
      [DATA_URN, 'https://data.invalid/data/v1'],
      [EXCHANGE_URN, 'https://hub.invalid/api/auth/oauth/token'],
    ]);
    expect(services.map((e) => (e.body as { kind: string }).kind)).toEqual([
      'app-runtime',
      'catalog',
      'data',
      'orchestration',
      'submit',
      'search',
      'data',
      'token-exchange',
    ]);
    for (const e of services) expect(e.schemas).toEqual([SERVICE]);
  });

  // The ledger of the machine-readable fields, every service at once: literals read off each
  // route's auth code (its wrapper, its scope gate), never off this builder or the descriptions.
  // A service gaining, losing or changing a token kind, scope, version or health route fails here.
  it('🔴 auth, api, health and app of every service', () => {
    const out = buildEntities([], {
      baseUrl: 'https://site.example',
      appSearchUrl: 'https://search.invalid/search',
      appDataUrl: 'https://data.invalid/data/v1',
      blockTokenExchangeUrl: 'https://hub.invalid/api/auth/oauth/token',
    });
    const fields = Object.fromEntries(
      (out.get(SERVICE) ?? []).map((e) => {
        const { auth, api, health, app } = e.body as Record<string, unknown>;
        return [e.urn, { auth, api, health, app }];
      })
    );
    const SITE_HEALTH = { url: 'https://site.example/api/readyz' };
    expect(fields).toEqual({
      [RUNTIME_URN]: { auth: undefined, api: undefined, health: SITE_HEALTH, app: undefined },
      [CATALOG_URN]: {
        auth: {
          required: false,
          scheme: 'bearer',
          tokens: ['api-key', 'oauth'],
        },
        api: { version: 'v1' },
        health: undefined,
        app: undefined,
      },
      [STORAGE_URN]: {
        auth: {
          required: true,
          scheme: 'bearer',
          tokens: ['app-block', 'oauth'],
          scopes: ['apps:storage'],
        },
        api: { version: 'v1' },
        health: undefined,
        app: undefined,
      },
      [WORKFLOWS_URN]: {
        auth: {
          required: true,
          scheme: 'bearer',
          tokens: ['app-block'],
          scopes: ['ai:write:budgeted'],
        },
        api: { version: 'v1' },
        health: undefined,
        app: undefined,
      },
      [SUBMIT_URN]: {
        auth: {
          required: true,
          scheme: 'bearer',
          tokens: ['api-key', 'oauth'],
          scopes: ['AppBlocksSubmit'],
        },
        api: { version: 'v1' },
        health: undefined,
        app: undefined,
      },
      [SEARCH_URN]: {
        auth: { required: false },
        api: undefined,
        health: undefined,
        app: undefined,
      },
      [DATA_URN]: {
        auth: { required: true, scheme: 'bearer', tokens: ['app-block', 'oauth'] },
        api: { version: 'v1' },
        health: undefined,
        app: undefined,
      },
      [EXCHANGE_URN]: {
        auth: undefined,
        api: undefined,
        health: { url: 'https://hub.invalid/api/health' },
        app: undefined,
      },
    });
    // An omitted field is absent from the body, never present as undefined or null.
    for (const e of out.get(SERVICE) ?? []) {
      const undefinedKeys = Object.entries(e.body as object)
        .filter(([, v]) => v === undefined)
        .map(([k]) => k);
      expect(undefinedKeys, e.urn).toEqual([]);
    }
  });

  // api.version repeats the version the endpoint's path names; this keeps the two from drifting.
  it('api.version is the version segment of the endpoint path', () => {
    const out = buildEntities([], {
      baseUrl: 'https://site.example',
      appSearchUrl: 'https://search.invalid/search',
      appDataUrl: 'https://data.invalid/data/v1',
      blockTokenExchangeUrl: 'https://hub.invalid/api/auth/oauth/token',
    });
    const versioned = (out.get(SERVICE) ?? []).flatMap((e) => {
      const body = e.body as { endpoint: string; api?: { version: string } };
      return body.api ? [[e.urn, body.api.version, new URL(body.endpoint).pathname] as const] : [];
    });
    expect(versioned.length).toBe(5);
    for (const [urn, version, path] of versioned) {
      expect({ urn, segments: path.split('/') }).toEqual({
        urn,
        segments: expect.arrayContaining([version]),
      });
    }
  });

  it('app data takes api.version from its endpoint path, and has none without a version segment', () => {
    const v2 = buildEntities([], {
      baseUrl: 'https://site.example',
      appDataUrl: 'https://data.invalid/data/v2',
    });
    const bare = buildEntities([], {
      baseUrl: 'https://site.example',
      appDataUrl: 'https://data.invalid/data',
    });
    const api = (sets: typeof v2) =>
      (
        (sets.get(SERVICE) ?? []).find((e) => e.urn === 'urn:apps.civitai.com:service/app-data@1')!
          .body as {
          api?: unknown;
        }
      ).api;
    expect(api(v2)).toEqual({ version: 'v2' });
    expect(api(bare)).toBeUndefined();
  });

  it('the hub health URL sits beside the token endpoint under the issuer path, and only there', () => {
    const at = (url: string) =>
      (
        serviceOf(buildEntities([], { ...ON, blockTokenExchangeUrl: url }), EXCHANGE_URN).body as {
          health?: unknown;
        }
      ).health;
    expect(at('https://hub.invalid/auth/api/auth/oauth/token')).toEqual({
      url: 'https://hub.invalid/auth/api/health',
    });
    // Not the hub's token endpoint: no health URL is guessed for it.
    expect(at('https://hub.invalid/oauth/token')).toBeUndefined();
  });

  it('rev changes with the body and only with it', () => {
    const again = buildEntities([ORBIT, TIDE, SUSPENDED], ON);
    const renamed = buildEntities([{ ...ORBIT, listing: listing({ name: 'Orbit Notes II' }) }], {
      baseUrl: 'https://site.example',
    });
    const rev = (s: ReturnType<typeof buildEntities>) => (s.get(APP) ?? [])[0].rev;
    expect(rev(again)).toBe(rev(sets));
    expect(rev(renamed)).not.toBe(rev(sets));
  });

  it('the enforced manifest is the newest step: a head wider than every approved request mints', () => {
    const diverged: CatalogApp = {
      ...ORBIT,
      approved: [release('pubreq_1', '1.0.0', 10)],
      block: {
        ...ORBIT.block!,
        version: '1.0.0',
        manifest: { blockId: 'orbit-notes', ...cards(30) },
      },
    };
    const out = buildEntities([diverged], ON);
    expect(urns(out, SCHEMA)).toEqual([
      ...OWN_SCHEMAS,
      'urn:schema:apps.civitai.com:orbit-notes/cards@v1',
      'urn:schema:apps.civitai.com:orbit-notes/cards@v2',
    ]);
    expect(urns(out, RELEASE)).toEqual(['urn:apps.civitai.com:app/orbit-notes@1.0.0']);
  });
});

describe('parseAppSearchUrl (REGISTRY_ADAPTER_APP_SEARCH_URL)', () => {
  it.each([undefined, ''])('%o: not published', (raw) => {
    expect(parseAppSearchUrl(raw)).toBeUndefined();
  });

  it.each([
    ['https://search.invalid/search', 'https://search.invalid/search'],
    ['https://search.invalid:8443/v1/search', 'https://search.invalid:8443/v1/search'],
    // Normalized: the parser's href, not the raw text.
    ['  https://search.invalid/search\n', 'https://search.invalid/search'],
    ['https://SEARCH.invalid/search', 'https://search.invalid/search'],
    ['https://search.invalid', 'https://search.invalid/'],
  ])('%j: published as %s', (raw, href) => {
    expect(parseAppSearchUrl(raw)).toBe(href);
  });

  it.each([
    ['http://search.invalid/search', /must be an https: URL, got http:/],
    ['ftp://search.invalid/search', /must be an https: URL, got ftp:/],
    ['javascript:alert(1)', /must be an https: URL, got javascript:/],
    ['search.invalid/search', /is not a URL/],
    ['/search', /is not a URL/],
    [' ', /is not a URL/],
    ['https://user:pw@search.invalid/search', /must not carry credentials/],
    ['https://search.invalid:8443/v1/search?x=1', /must not carry a query string or fragment/],
    ['https://search.invalid/search?', /must not carry a query string or fragment/],
    ['https://search.invalid/search#top', /must not carry a query string or fragment/],
    ['https://search.invalid/search#', /must not carry a query string or fragment/],
  ])('%s: refused at startup', (raw, message) => {
    expect(() => parseAppSearchUrl(raw)).toThrow(message);
  });
});

describe('parseAppDataUrl (REGISTRY_ADAPTER_APP_DATA_URL)', () => {
  it.each([undefined, ''])('%o: not published', (raw) => {
    expect(parseAppDataUrl(raw)).toBeUndefined();
  });

  it.each([
    ['https://data.invalid/data/v1', 'https://data.invalid/data/v1'],
    ['https://data.invalid:8443/data/v1', 'https://data.invalid:8443/data/v1'],
    // Normalized: the parser's href, not the raw text.
    ['  https://data.invalid/data/v1\n', 'https://data.invalid/data/v1'],
    ['https://DATA.invalid/data/v1', 'https://data.invalid/data/v1'],
    ['https://data.invalid', 'https://data.invalid/'],
  ])('%j: published as %s', (raw, href) => {
    expect(parseAppDataUrl(raw)).toBe(href);
  });

  // The whole message, so each refusal names this variable (not the search one's).
  it.each([
    [
      'http://data.invalid/data/v1',
      'REGISTRY_ADAPTER_APP_DATA_URL must be an https: URL, got http:',
    ],
    ['ftp://data.invalid/data/v1', 'REGISTRY_ADAPTER_APP_DATA_URL must be an https: URL, got ftp:'],
    ['javascript:alert(1)', 'REGISTRY_ADAPTER_APP_DATA_URL must be an https: URL, got javascript:'],
    ['data.invalid/data/v1', 'REGISTRY_ADAPTER_APP_DATA_URL is not a URL: "data.invalid/data/v1"'],
    ['/data/v1', 'REGISTRY_ADAPTER_APP_DATA_URL is not a URL: "/data/v1"'],
    [' ', 'REGISTRY_ADAPTER_APP_DATA_URL is not a URL: " "'],
    [
      'https://user:pw@data.invalid/data/v1',
      'REGISTRY_ADAPTER_APP_DATA_URL must not carry credentials',
    ],
    [
      'https://user@data.invalid/data/v1',
      'REGISTRY_ADAPTER_APP_DATA_URL must not carry credentials',
    ],
    [
      'https://data.invalid/data/v1?x=1',
      'REGISTRY_ADAPTER_APP_DATA_URL must not carry a query string or fragment',
    ],
    [
      'https://data.invalid/data/v1?',
      'REGISTRY_ADAPTER_APP_DATA_URL must not carry a query string or fragment',
    ],
    [
      'https://data.invalid/data/v1#top',
      'REGISTRY_ADAPTER_APP_DATA_URL must not carry a query string or fragment',
    ],
    [
      'https://data.invalid/data/v1#',
      'REGISTRY_ADAPTER_APP_DATA_URL must not carry a query string or fragment',
    ],
  ])('%s: refused at startup', (raw, message) => {
    expect(() => parseAppDataUrl(raw)).toThrow(new Error(message));
  });

  it('the search variable keeps its own name in its refusals', () => {
    expect(() => parseAppSearchUrl('http://search.invalid/s')).toThrow(
      new Error('REGISTRY_ADAPTER_APP_SEARCH_URL must be an https: URL, got http:')
    );
    expect(() => parseServiceUrl('SOME_OTHER_URL', 'https://u@x.invalid/')).toThrow(
      new Error('SOME_OTHER_URL must not carry credentials')
    );
  });
});

describe('blockTokenExchangeEndpoint (from AUTH_JWT_ISSUER)', () => {
  it.each([
    ['https://hub.invalid', 'https://hub.invalid/api/auth/oauth/token'],
    ['https://hub.invalid/', 'https://hub.invalid/api/auth/oauth/token'],
    ['https://HUB.invalid//', 'https://hub.invalid/api/auth/oauth/token'],
    [' https://hub.invalid ', 'https://hub.invalid/api/auth/oauth/token'],
    ['https://hub.invalid/auth', 'https://hub.invalid/auth/api/auth/oauth/token'],
  ])('%s: the token endpoint %s', (issuer, endpoint) => {
    expect(blockTokenExchangeEndpoint(issuer)).toBe(endpoint);
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', ' '],
    ['http', 'http://hub.invalid'],
    ['not a URL', 'hub.invalid'],
    ['credentials', 'https://u:p@hub.invalid'],
    ['query', 'https://hub.invalid?x=1'],
    ['empty query', 'https://hub.invalid?'],
    ['fragment', 'https://hub.invalid#x'],
  ])('%s: nothing is published, and nothing throws', (_name, issuer) => {
    expect(blockTokenExchangeEndpoint(issuer)).toBeUndefined();
  });
});

// main() passes exactly these options to buildEntitiesPerRead.
describe('entityOptionsFromEnv (the adapter environment to buildEntities options)', () => {
  it('every endpoint set: each is passed on', () => {
    expect(
      entityOptionsFromEnv({
        NEXT_PUBLIC_BASE_URL: 'https://site.example/',
        REGISTRY_ADAPTER_APP_SEARCH_URL: 'https://search.example/s',
        REGISTRY_ADAPTER_APP_DATA_URL: 'https://data.example/v1',
        AUTH_JWT_ISSUER: 'https://auth.example',
      })
    ).toEqual({
      baseUrl: 'https://site.example',
      appSearchUrl: 'https://search.example/s',
      appDataUrl: 'https://data.example/v1',
      blockTokenExchangeUrl: 'https://auth.example/api/auth/oauth/token',
    });
  });

  it('the exchange is published from AUTH_JWT_ISSUER and builds its service entity', () => {
    const opts = entityOptionsFromEnv({ AUTH_JWT_ISSUER: 'https://auth.example' });
    expect(opts.blockTokenExchangeUrl).toBe('https://auth.example/api/auth/oauth/token');
    expect(urns(buildEntities([], opts), SERVICE)).toContain(EXCHANGE_URN);
  });

  // The verifier defaults an unset issuer to the hub's own; the exchange is still not published.
  it('nothing set: the default site origin, and no optional service', () => {
    const opts = entityOptionsFromEnv({});
    expect(opts).toEqual({ baseUrl: 'https://civitai.com' });
    expect(urns(buildEntities([], opts), SERVICE)).not.toContain(EXCHANGE_URN);
  });

  it('an unusable issuer publishes nothing and never throws; an unusable *_URL throws', () => {
    expect(entityOptionsFromEnv({ AUTH_JWT_ISSUER: 'http://auth.example' })).toEqual({
      baseUrl: 'https://civitai.com',
    });
    expect(() =>
      entityOptionsFromEnv({ REGISTRY_ADAPTER_APP_DATA_URL: 'http://data.example/v1' })
    ).toThrow(new Error('REGISTRY_ADAPTER_APP_DATA_URL must be an https: URL, got http:'));
  });
});

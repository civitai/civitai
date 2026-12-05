/**
 * The schema documents of the app, release and runtime entities. The adapter brings its own: they
 * are published as schema entities of its namespace beside the collection schemas, and every app,
 * release and runtime entity claims one of them.
 *
 * A schema changes only additively (annotations and new optional properties) within its `@v1`;
 * anything else is a new major.
 */
import {
  APP_RELEASE_SCHEMA,
  APP_SCHEMA,
  STORE_LISTING_SCHEMA,
  SERVICE_SCHEMA,
} from '~/server/registry-adapter/urn';

const DIALECT = 'https://json-schema.org/draft/2020-12/schema';
const nullableString = { type: ['string', 'null'] };

export const ENTITY_SCHEMA_DOCUMENTS: ReadonlyArray<Record<string, unknown>> = [
  {
    $schema: DIALECT,
    $id: APP_SCHEMA,
    title: 'An app listed in an app store',
    type: 'object',
    required: ['slug', 'name', 'kind', 'contentRating'],
    properties: {
      slug: { type: 'string' },
      name: { type: 'string' },
      kind: { enum: ['onsite', 'offsite'] },
      contentRating: {
        ...nullableString,
        description:
          'The content rating of the app, or null when it has none (an off-site app may have no rating). Also the rating of every document this app publishes: a document carries no rating of its own, so a consumer joins it to its app entity.',
      },
      listingContentRating: {
        ...nullableString,
        description:
          "The store listing's own content rating, without the block fallback `contentRating` has: what the store filters its search on. Null when the listing has none",
      },
      tagline: nullableString,
      category: nullableString,
      iconUrl: nullableString,
      creator: nullableString,
      runtime: { type: 'string', description: 'URN of the runtime record its releases run on' },
      externalUrl: nullableString,
      release: { type: 'string', description: 'URN of the current release' },
      forkOf: {
        type: 'string',
        description: 'URN of the app this one was forked from, when that app is listed too',
      },
    },
  },
  {
    $schema: DIALECT,
    $id: APP_RELEASE_SCHEMA,
    title: 'One released version of an app',
    type: 'object',
    required: ['app', 'version', 'manifest', 'manifestHash', 'runtime'],
    properties: {
      app: { type: 'string' },
      version: { type: 'string' },
      manifest: { type: 'object' },
      manifestHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      runtime: { type: 'string' },
      contentRating: { type: 'string' },
      bundleSha256: { type: 'string' },
      source: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          commit: { type: 'string' },
          claimedCommit: { type: 'string' },
        },
      },
      collections: { type: 'object', additionalProperties: { type: 'string' } },
      releasedAt: { type: 'string', format: 'date-time' },
    },
  },
  {
    $schema: DIALECT,
    $id: SERVICE_SCHEMA,
    title: 'A service that answers questions about entities, found through the registry',
    type: 'object',
    required: ['name', 'kind', 'endpoint'],
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      kind: { type: 'string', examples: ['search'] },
      reads: { type: 'string', description: 'URN of the schema whose entities it answers about' },
      endpoint: { type: 'string', format: 'uri' },
      parameters: { type: 'object', additionalProperties: { type: 'string' } },
      auth: {
        type: 'object',
        description:
          'How a caller authenticates, machine-readable. Absent: not declared (read the description). The description stays the authority on per-operation detail.',
        required: ['required'],
        properties: {
          required: {
            type: 'boolean',
            description:
              'Whether every call needs a credential. False: a call without one is answered (as an anonymous caller).',
          },
          scheme: {
            type: 'string',
            examples: ['bearer'],
            description: 'How a token is sent: bearer is `Authorization: Bearer <token>`.',
          },
          tokens: {
            type: 'array',
            items: { type: 'string' },
            uniqueItems: true,
            examples: [['app-block', 'oauth', 'api-key', 'civitai-session']],
            description:
              "The kinds of credential the service accepts: app-block (an App Block token), oauth (a Civitai OAuth access token), api-key (a Civitai API key), civitai-session (the site's signed-in session cookie, sent as a cookie rather than under scheme).",
          },
          scopes: {
            type: 'array',
            items: { type: 'string' },
            uniqueItems: true,
            description:
              'Scopes a scoped token (an App Block token or OAuth access token) must carry for any call; an operation may need more, as the description says. Where tokens includes api-key, a Full Access API key stands in for them.',
          },
        },
      },
      api: {
        type: 'object',
        description: "The version of the service's API.",
        properties: {
          version: {
            type: 'string',
            examples: ['v1'],
            description: 'The API version the endpoint serves, as its path names it.',
          },
        },
      },
      health: {
        type: 'object',
        description:
          'An unauthenticated health route of the service. Absent when it has none a caller can reach.',
        required: ['url'],
        properties: {
          url: {
            type: 'string',
            format: 'uri',
            description: 'Absolute https URL; answers 200 while the service is up.',
          },
        },
      },
      app: {
        type: 'string',
        description:
          "URN of the app that provides this service, for a service an app registers. Absent on the platform's own services.",
      },
    },
  },
];

const count = { type: 'integer', minimum: 0 };
const chip = {
  type: 'object',
  properties: { id: { type: 'integer' }, username: nullableString, image: nullableString },
};

/**
 * The listing schema. Not one of {@link ENTITY_SCHEMA_DOCUMENTS}: it is published only while the
 * listing stream is switched on, and only to the audiences that may read it (`listing-stream.ts`).
 */
export const STORE_LISTING_SCHEMA_DOCUMENT: Record<string, unknown> = {
  $schema: DIALECT,
  $id: STORE_LISTING_SCHEMA,
  title: "An app's store listing: what a store card and detail page show, with its stats",
  type: 'object',
  required: ['app', 'slug', 'name', 'kind', 'contentRating', 'media', 'stats'],
  properties: {
    app: { type: 'string', description: 'URN of the app entity this listing presents' },
    id: {
      type: 'string',
      description:
        "The listing's id: the store card's key, and the store's tie-break in every sort",
    },
    slug: { type: 'string' },
    name: { type: 'string' },
    kind: { enum: ['onsite', 'offsite'] },
    contentRating: {
      ...nullableString,
      description:
        "The app entity's rating; the listing reaches exactly the audiences the app does",
    },
    listingContentRating: {
      ...nullableString,
      description:
        "The listing's own content rating, without the block fallback `contentRating` has: what the store gates the listing and its media on, and shows on the card. Null when the listing has none",
    },
    tagline: nullableString,
    category: nullableString,
    description: nullableString,
    iconUrl: {
      ...nullableString,
      description: "The app entity's icon, capped at the listing's rating; `media` has the rest",
    },
    media: {
      type: 'array',
      description:
        'Every image the store may show, each with its own rating: a subscription receives the items whose rating its audience admits under the app-rating rule (pg and pg13 for all). Apply the listing-rating ceiling and the host rule per request. `host: red` is a civitai.red override, shown only on a red-capable host, preferred there over the own image of its slot. Order: own icon, own cover, screenshots in order, red icon, red cover',
      items: {
        type: 'object',
        required: ['slot', 'host', 'url', 'nsfwLevel', 'rating'],
        properties: {
          slot: { enum: ['icon', 'cover', 'screenshot'] },
          host: { enum: ['any', 'red'] },
          url: { type: 'string' },
          nsfwLevel: { type: 'integer' },
          rating: { enum: ['pg', 'pg13', 'r', 'x', 'xxx'] },
          caption: { ...nullableString, description: 'Screenshot only' },
          coverUrl: { type: 'string', description: 'Screenshot only: its rendition as a cover' },
          videoUrl: {
            type: 'string',
            description:
              'A video cover only: its playable rendition, `url` being its still. Absent for an image',
          },
        },
      },
    },
    creator: { ...chip, type: ['object', 'null'] },
    isBeta: { type: 'boolean' },
    isOfficial: { type: 'boolean' },
    appBlockId: {
      ...nullableString,
      description: "On-site only: the id of the app's backing block, as the store card carries it",
    },
    hasPage: { type: 'boolean', description: 'On-site only: the app declares a launch page' },
    liveUrl: { type: 'string', description: "On-site only: the app's standalone origin" },
    externalUrl: { ...nullableString, description: 'Off-site only' },
    connectClientId: {
      ...nullableString,
      description:
        "Off-site only: the public OAuth client id of the app's account connection, as the store's detail page carries it; null when it has none",
    },
    stats: {
      type: 'object',
      description: 'Rollups refreshed by a periodic job, so they move at its cadence',
      required: [
        'recommendedCount',
        'notRecommendedCount',
        'recommendPct',
        'reviewCount',
        'openCount',
        'installCount',
      ],
      properties: {
        recommendedCount: count,
        notRecommendedCount: count,
        recommendPct: { type: ['number', 'null'], minimum: 0, maximum: 1 },
        reviewCount: count,
        openCount: { type: ['integer', 'null'], minimum: 0, description: 'null for off-site' },
        installCount: count,
      },
    },
    createdAt: {
      type: 'string',
      format: 'date-time',
      description: "When the listing was created: the store's `newest` sort key",
    },
    updatedAt: { type: ['string', 'null'], format: 'date-time' },
    serialId: {
      type: 'integer',
      description: "The listing's integer id, which its comment thread is keyed on",
    },
    collaborators: {
      type: 'array',
      description: "The app's public byline: accepted collaborators who chose to be shown",
      items: chip,
    },
    sourceRepoUrl: { ...nullableString, description: "The app's public source repository" },
    issueTrackerUrl: { ...nullableString, description: "The app's issue tracker or support link" },
    actionsRunSource: {
      type: ['object', 'null'],
      description:
        'On-site only: the public GitHub Actions run that submitted the serving version. A fact about the run, not about the bundle',
      required: ['repository', 'tag', 'sha'],
      properties: {
        repository: { type: 'string' },
        tag: { type: 'string' },
        sha: { type: 'string' },
      },
    },
    scopes: {
      type: 'array',
      items: { type: 'string' },
      description: "On-site only: the app's approved scope ids. Empty otherwise",
    },
    connectScopes: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Off-site only: the account permissions the app is approved to ask for, while it has a connect client. Empty otherwise',
    },
    betaMessage: { ...nullableString, description: "The author's beta note, only while isBeta" },
    forkable: { type: 'boolean', description: 'On-site only: the author lets others fork it' },
    forkOf: {
      type: ['object', 'null'],
      description:
        'Null unless the app is a fork. `slug` names the parent app when this subscription may read it, and is null when the parent is hidden from it or gone: show the parent only if it is visible to the viewer, else that it came from an app that is not available',
      required: ['slug'],
      properties: { slug: nullableString },
    },
    subListings: {
      type: 'array',
      description:
        "The items the app placed in the store, each shown as its own store card beside the app: those the store could show some viewer, in id order. A subscription receives the items whose card rating its audience admits under the app-rating rule, and an item's image only when its own rating is admitted. Apply per request the store's mature rule to `contentRating`, and the item image ceiling (the card rating, the viewer's levels and the host rule) to `image` and to the app's own icon and cover, the item card's fallbacks",
      items: {
        type: 'object',
        required: [
          'id',
          'title',
          'tagline',
          'contentRating',
          'cardContentRating',
          'author',
          'sortTime',
          'runHref',
          'external',
          'image',
        ],
        properties: {
          id: { type: 'string', description: "The item's id: its card's key and tie-break" },
          title: { type: 'string' },
          tagline: nullableString,
          contentRating: {
            ...nullableString,
            description: "The item's own rating, which the store's mature rule is applied to",
          },
          cardContentRating: {
            ...nullableString,
            description:
              "The card's rating: the stricter of the app's and the item's. The card shows it and caps its images at it",
          },
          author: chip,
          sortTime: {
            type: 'string',
            format: 'date-time',
            description: "When the item was approved (else created): the store's `newest` sort key",
          },
          runHref: {
            type: 'string',
            description:
              "The card's link: under the app's run route, or, when `external`, the off-site app's page for the item",
          },
          external: { type: 'boolean', description: 'The link leaves Civitai' },
          image: {
            type: ['object', 'null'],
            description: "The item's own image at cover width, rated on its own; null when none",
            required: ['url', 'nsfwLevel', 'rating'],
            properties: {
              url: { type: 'string' },
              nsfwLevel: { type: 'integer' },
              rating: { enum: ['pg', 'pg13', 'r', 'x', 'xxx'] },
            },
          },
        },
      },
    },
    subListingsOmitted: {
      ...count,
      description:
        'How many more items the store shows beside the app than `subListings` carries: a body carries at most a fixed number of them, the most recently approved. Usually 0',
    },
  },
};

/**
 * The input schemas of the endpoints the Go feed service ports (apps/feed-go, DESIGN.md §5.1), as zod's
 * JSON-Schema projection of the schemas the routes parse: each schema's top-level keys and the
 * defaults it applies to an absent key.
 *
 *   - `getInfiniteImagesSchema`: `image.getImagesAsPostsInfinite` and `image.getInfinite`.
 *   - `getAllModelsSchema`: `model.getAll` (its router input, `getAllModelsInputSchema`).
 *   - `imagesEndpointSchema`: `GET /api/v1/images`.
 *   - `siteSearchParamsSchema`, `siteMultiSearchSchema` (and `siteMultiSearchQuerySchema`, one of its
 *     `queries`) and `siteFacetSearchSchema`: `POST /api/search/[...path]`.
 *
 * The Go parsers accept only the keys listed here, and fall back (`input-unknown-key`) on any other, so
 * a key the app adds to a schema is never silently dropped by a Go build that does not know it.
 *
 * Writes apps/feed-go/internal/inputschema/schemas.json:
 *
 *   pnpm exec tsx scripts/feed-go-input-schemas.ts
 *
 * `scripts/__tests__/feed-go-input-schemas.schema-drift.test.ts` fails when the committed file
 * differs from this output, so a schema change cannot land without regenerating it.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';
import { IMAGE_IDS_BATCH_MAX } from '~/server/common/constants';
import { getInfiniteImagesSchema } from '~/server/schema/image.schema';
import { imagesEndpointSchema } from '~/server/schema/images-endpoint.schema';
import { getAllModelsInputSchema, modelsEndpointSchema } from '~/server/schema/model.schema';
import {
  siteFacetSearchSchema,
  siteMultiSearchSchema,
  siteSearchParamsSchema,
} from '~/server/schema/site-search.schema';

export const FEED_GO_INPUT_SCHEMAS_PATH = join(
  __dirname,
  '..',
  'apps/feed-go/internal/inputschema/schemas.json'
);

type Projected = {
  properties?: Record<string, { default?: unknown; items?: { enum?: unknown[] } }>;
};

function project(schema: z.ZodType) {
  // The INPUT side (what a request may carry), with any type JSON Schema cannot express (a transform, a
  // Date, a bigint) projected as `{}`: only the keys and the defaults are read.
  const projected = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Projected;
  const properties = projected.properties ?? {};
  const keys = Object.keys(properties).sort();
  const defaults: Record<string, unknown> = {};
  for (const key of keys) {
    const value = properties[key]?.default;
    if (value !== undefined) defaults[key] = value;
  }
  // The values an array of an enum may hold, read off the OUTPUT side: a comma-delimited enum list
  // (commaDelimitedEnumArray) is a preprocess, whose input side is `{}`, so only what it parses to
  // names them. A key whose output is not an array of an enum is not listed.
  const output = z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any' }) as Projected;
  const itemEnums: Record<string, unknown[]> = {};
  for (const key of keys) {
    const values = output.properties?.[key]?.items?.enum;
    if (values) itemEnums[key] = values;
  }
  return { keys, defaults, itemEnums };
}

// `/api/v1/images` keys whose repeated form (`?tags=1&tags=2`, an array in req.query) the schema
// accepts: each preprocess keeps an array as it is. Every other key rejects an array.
const IMAGES_ENDPOINT_ARRAY_KEYS = new Set(['ids', 'tags', 'baseModels']);
// `/api/v1/images` keys whose rejection of a string is the same issue whatever the string: an enum, a
// booleanString, `nsfw`'s union of both, or `username`'s pattern (no issue names the value it received).
const IMAGES_ENDPOINT_STRING_KEYS = [
  'username',
  'period',
  'sort',
  'nsfw',
  'type',
  'withMeta',
  'requiringMeta',
  'flatMeta',
  'withTags',
];

/**
 * The issues imagesEndpointSchema reports for the inputs feed-go answers the route's 400 to (its
 * `{ error: ZodError }` body; apps/feed-go/internal/feed/v1issues.go): the schema's own issue
 * objects, so a new enum value or a zod upgrade changes this file rather than leaving a stale copy in
 * Go.
 *
 *   - `order`: the shape's keys in declaration order, the order zod reports one issue per key in;
 *   - `repeated`: per key that rejects an array, its one issue for a repeated query key (an array of
 *     two strings, the shortest req.query holds for a repeated key; the issue names no value);
 *   - `invalid`: per IMAGES_ENDPOINT_STRING_KEYS key, its one issue for a string it rejects;
 *   - `item`: `baseModels`' issue for an element that is no base model name, at index 0 (Go writes
 *     the element's own index into `path`);
 *   - `nan`: per numeric key, its issue for a string Number() reads as NaN (sent 'feed-go-invalid'):
 *     numericString's custom issue names the value (Go writes the request's value in its place),
 *     `browsingLevel`'s z.coerce issue does not;
 *   - `range`: `limit`'s and `browsingLevel`'s issues below their minimum (`<key>.min`, sent -1) and
 *     above their maximum (`<key>.max`, sent one past it);
 *   - `element`: per kind of rejected element, its issue at index 0 (`ids.nan`, `ids.min` for 0,
 *     `ids.int` for 1.5, `ids.infinity` and `ids.negInfinity` for the strings Number() reads as
 *     Infinity and -Infinity, `tags.nan`; Go writes the element's own index into `path`);
 *   - `tooMany`: `ids`' issue for more parts than IMAGE_IDS_BATCH_MAX (the only issue zod reports
 *     then, whatever the parts hold);
 *   - `infinite`: per numeric key, its issue for a string Number() reads as Infinity
 *     (`<key>.infinity`, sent 'Infinity') and as -Infinity (`<key>.negInfinity`, sent '-Infinity'):
 *     z.number() refuses a non-finite number, and the issue names no value but its sign;
 *   - `fraction`: `browsingLevel`'s issue for a finite number that is no integer (sent 1.5; its
 *     `.int()` reports only that, whatever the value's sign or size).
 *
 * Each is checked to be exactly one issue on that key's path, or the projection throws.
 */
function imagesEndpointIssues() {
  const order = Object.keys(imagesEndpointSchema.shape);
  const one = (key: string, value: unknown, path: (string | number)[]) => {
    const r = imagesEndpointSchema.safeParse({ [key]: value });
    const issues = r.success ? [] : r.error.issues;
    if (issues.length !== 1 || JSON.stringify(issues[0].path) !== JSON.stringify(path))
      throw new Error(`imagesEndpointSchema ${key}: expected one issue at ${JSON.stringify(path)}`);
    return issues[0];
  };
  const repeated: Record<string, unknown> = {};
  for (const key of order) {
    if (!IMAGES_ENDPOINT_ARRAY_KEYS.has(key)) repeated[key] = one(key, ['', ''], [key]);
  }
  const invalid: Record<string, unknown> = {};
  for (const key of IMAGES_ENDPOINT_STRING_KEYS) invalid[key] = one(key, 'feed-go-invalid', [key]);
  const item = { baseModels: one('baseModels', ['feed-go-invalid'], ['baseModels', 0]) };
  const nan: Record<string, unknown> = {};
  for (const key of IMAGES_ENDPOINT_NUMBER_KEYS) nan[key] = one(key, 'feed-go-invalid', [key]);
  const range = {
    'limit.min': one('limit', '-1', ['limit']),
    'limit.max': one('limit', '201', ['limit']),
    'browsingLevel.min': one('browsingLevel', '-1', ['browsingLevel']),
    'browsingLevel.max': one('browsingLevel', '2147483648', ['browsingLevel']),
  };
  const element = {
    'ids.nan': one('ids', 'feed-go-invalid', ['ids', 0]),
    'ids.min': one('ids', '0', ['ids', 0]),
    'ids.int': one('ids', '1.5', ['ids', 0]),
    'ids.infinity': one('ids', 'Infinity', ['ids', 0]),
    'ids.negInfinity': one('ids', '-Infinity', ['ids', 0]),
    'tags.nan': one('tags', 'feed-go-invalid', ['tags', 0]),
  };
  const tooMany = {
    ids: one(
      'ids',
      Array(IMAGE_IDS_BATCH_MAX + 1)
        .fill('1')
        .join(','),
      ['ids']
    ),
  };
  const infinite: Record<string, unknown> = {};
  for (const key of IMAGES_ENDPOINT_NUMBER_KEYS) {
    infinite[`${key}.infinity`] = one(key, 'Infinity', [key]);
    infinite[`${key}.negInfinity`] = one(key, '-Infinity', [key]);
  }
  const fraction = { browsingLevel: one('browsingLevel', '1.5', ['browsingLevel']) };
  return { order, repeated, invalid, item, nan, range, element, tooMany, infinite, fraction };
}

// `/api/v1/images` keys read as numbers: numericString's (a NaN is its custom issue) and
// `browsingLevel` (z.coerce.number(): a NaN is an invalid_type issue).
const IMAGES_ENDPOINT_NUMBER_KEYS = [
  'limit',
  'page',
  'postId',
  'modelId',
  'modelVersionId',
  'imageId',
  'userId',
  'browsingLevel',
];

// `/api/v1/models` keys whose rejection of a string is the same issue whatever the string: an enum
// (`types` and `status` are a union of the enum and its array, whose issue names no value either), or a
// booleanString.
const MODELS_ENDPOINT_STRING_KEYS = [
  'sort',
  'period',
  'periodMode',
  'types',
  'status',
  'earlyAccess',
  'paidAccess',
  'supportsGeneration',
  'archived',
  'nsfw',
  'primaryFileOnly',
];

/**
 * The issues modelsEndpointSchema reports for the inputs feed-go answers `/api/v1/models`' 400 to
 * (`res.status(400).json({ error: parsedParams.error })`; apps/feed-go/internal/v1models/issues.go), in
 * imagesEndpointIssues' shape:
 *
 *   - `order`: the shape's keys in declaration order;
 *   - `repeated`: `query`'s issue for a repeated query key (an array where the schema takes a string);
 *   - `invalid`: per MODELS_ENDPOINT_STRING_KEYS key, its one issue for a string it rejects;
 *   - `item`: per array key Go answers an element of, its issue for a bad element at index 0 (an
 *     `allowCommercialUse` value outside CommercialUse, an `ids` part Number() reads as NaN).
 */
function modelsEndpointIssues() {
  const order = Object.keys(modelsEndpointSchema.shape);
  const one = (key: string, value: unknown, path: (string | number)[]) => {
    const r = modelsEndpointSchema.safeParse({ [key]: value });
    const issues = r.success ? [] : r.error.issues;
    if (issues.length !== 1 || JSON.stringify(issues[0].path) !== JSON.stringify(path))
      throw new Error(`modelsEndpointSchema ${key}: expected one issue at ${JSON.stringify(path)}`);
    return issues[0];
  };
  const repeated = { query: one('query', ['', ''], ['query']) };
  const invalid: Record<string, unknown> = {};
  for (const key of MODELS_ENDPOINT_STRING_KEYS) invalid[key] = one(key, 'feed-go-invalid', [key]);
  const item = {
    allowCommercialUse: one('allowCommercialUse', ['feed-go-invalid'], ['allowCommercialUse', 0]),
    ids: one('ids', ['feed-go-invalid'], ['ids', 0]),
  };
  return { order, repeated, invalid, item };
}

export function buildFeedGoInputSchemas() {
  return {
    imagesEndpointIssues: imagesEndpointIssues(),
    modelsEndpointIssues: modelsEndpointIssues(),
    getInfiniteImagesSchema: project(getInfiniteImagesSchema),
    getAllModelsSchema: project(getAllModelsInputSchema),
    imagesEndpointSchema: project(imagesEndpointSchema),
    siteSearchParamsSchema: project(siteSearchParamsSchema),
    siteMultiSearchSchema: project(siteMultiSearchSchema),
    siteMultiSearchQuerySchema: project(siteMultiSearchSchema.shape.queries.element),
    siteFacetSearchSchema: project(siteFacetSearchSchema),
  };
}

export function renderFeedGoInputSchemas() {
  return JSON.stringify(buildFeedGoInputSchemas(), null, 2) + '\n';
}

if (process.argv[1]?.endsWith('feed-go-input-schemas.ts')) {
  writeFileSync(FEED_GO_INPUT_SCHEMAS_PATH, renderFeedGoInputSchemas());
  console.log(`wrote ${FEED_GO_INPUT_SCHEMAS_PATH}`);
}

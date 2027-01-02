import superjson from 'superjson';
import { defaultGeneratorQueueInput } from '~/components/ImageGeneration/utils/generatedImagesQueryInput';
import { GenerationSort } from '~/server/common/enums';
import { PAGE_ROUTE_HEADER } from '~/shared/constants/page-route.constants';
import { clientTransformer } from '~/shared/utils/trpc-union-transformer';
import { trpcClientHeaders } from '~/utils/trpc-client-headers';

/**
 * /generate's first queue page, requested by an inline <head> script before the bundles load and
 * adopted by usePrefetchGeneratorQueue. The script runs only for default stored filters, because
 * the server cannot read them. The page adopts the response only when its own input has the same
 * key.
 */

/** Where the inline script leaves the request for the page. */
export const GENERATOR_QUEUE_EARLY_GLOBAL = '__civGeneratorQueue';

/**
 * `FiltersProvider`'s storage key for the generation filters, copied so the document's bundle does
 * not import FiltersProvider. Pinned to it in `__tests__/generatorQueueEarly.test.ts`.
 */
export const GENERATION_FILTERS_STORAGE_KEY = 'generation-filters';
const QUEUE_PATH = 'orchestrator.queryGeneratedImages';

type EarlyQueueRequest = { key: string; response: Promise<unknown> };

declare global {
  interface Window {
    [GENERATOR_QUEUE_EARLY_GLOBAL]?: EarlyQueueRequest;
  }
}

/** Key equal for equal inputs: keys sorted, `undefined` members dropped (as on the wire). */
export function generatorQueueInputKey(input: Record<string, unknown>): string {
  const entries = Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

/** JSON for an inline script: `<`, U+2028 and U+2029 escaped, so no value can end the element. */
function scriptJson(value: unknown) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * The URL the app's own tRPC client would request for the queue's first page with this input:
 * an unbatched GET whose input carries what the client adds to every first page (`direction`) and
 * every signed-in query (`authed`). The edge cache takes only that exact form
 * (`isCanonicalTrpcGetUrl` in `~/server/middleware.trpc`); pinned to it in
 * `__tests__/generatorQueueEarly.test.ts`.
 */
export function generatorQueueEarlyUrl(input: Record<string, unknown>) {
  const wire = Object.fromEntries(
    Object.entries({ ...input, direction: 'forward', authed: true }).filter(
      ([, value]) => value !== undefined
    )
  );
  return `/api/trpc/${QUEUE_PATH}?input=${encodeURIComponent(
    JSON.stringify(superjson.serialize(wire))
  )}`;
}

/** At most this many of the top card's images are preloaded. */
export const GENERATOR_QUEUE_PRELOAD_MAX = 4;

/**
 * The inline script's preload step (`generatorQueueImagePreload`), run on the parsed body of a 2xx
 * answer: a `<link rel=preload as=image>` in `<head>` for each of the top card's images that the
 * Queue is certain to render as an `<img>`, in the Queue's order, at most
 * `GENERATOR_QUEUE_PRELOAD_MAX`; the first at high priority. It hands the body on unchanged.
 *
 * 🔴 The href must be the `<img>`'s own `src`, byte for byte, or the preload is a second download.
 * `GeneratedImageOutput` hands `EdgeMedia2` `previewUrl ?? url`, and `resolveEdgeImageUrl` returns
 * an http(s) `src` unmodified (`isEdgeUrlPassthrough`) with no `srcSet` (no `hiDpi`), so only an
 * `http://` / `https://` URL is preloaded, as it stands. Pinned to the rendered Queue in
 * `Queue.firstPaint.browser.test.tsx`.
 *
 * Whether an output is shown depends on the domain and the request's rating rules (`BlobData`),
 * which the document cannot load, so only the subset every domain shows is taken: a landed
 * (`available`), unblocked, not-hidden `image` rated `pg`, or `pg13` under any cap but `pg`, from a
 * step whose output is not suppressed, in a workflow that is not a 3D one. Anything else (videos,
 * unrated outputs held for a rating, mature ones) is skipped. A devalue-encoded answer has no
 * `json` member and preloads nothing.
 */
const PRELOAD_STEP =
  `function(b){try{var d=b&&b.result&&b.result.data,w=d&&d.json&&d.json.items;w=w&&w[0];` +
  `if(!w||!w.steps)return b;var c=String(w.nsfwCap).toLowerCase(),n=0,i,j;` +
  `for(i=0;i<w.steps.length;i++)if(w.steps[i]&&w.steps[i].$type==="polyGen")return b;` +
  `for(i=0;i<w.steps.length;i++){var t=w.steps[i],m=(t&&t.metadata)||{},o=(t&&t.output)||[];` +
  `if(m.suppressOutput===true)continue;` +
  `for(j=0;j<o.length&&n<${GENERATOR_QUEUE_PRELOAD_MAX};j++){var x=o[j];` +
  `if(!x||x.type!=="image"||x.available!==true)continue;` +
  `if(x.blockedReason&&x.blockedReason!=="none")continue;` +
  `if(hidden(m.output,x.id)||hidden(m.images,x.id))continue;` +
  `var l=String(x.nsfwLevel).toLowerCase();if(l!=="pg"&&(l!=="pg13"||c==="pg"))continue;` +
  `var u=x.previewUrl!=null?x.previewUrl:x.url;` +
  `if(typeof u!=="string"||(u.indexOf("https://")&&u.indexOf("http://")))continue;` +
  `var k=document.createElement("link");k.setAttribute("rel","preload");` +
  `k.setAttribute("as","image");k.setAttribute("href",u);` +
  `if(!n)k.setAttribute("fetchpriority","high");document.head.appendChild(k);n++}}` +
  `}catch(e){}return b;` +
  `function hidden(g,id){return!!(g&&g[id]&&g[id].hidden)}}`;

/**
 * The inline script. It reads the stored generation filters and stops unless they are the
 * defaults (absent, or nothing but the default sort); otherwise it starts the request into
 * `window.__civGeneratorQueue` as `{ key, response }`, where `response` resolves to the parsed body
 * of a 2xx answer and to `null` on anything else. With `imagePreload`, it also preloads the top
 * card's images from that body (`PRELOAD_STEP`). It never throws.
 */
export function generatorQueueEarlyScript({
  imagePreload = false,
}: { imagePreload?: boolean } = {}): string {
  const input = defaultGeneratorQueueInput();
  const { 'x-client-date': _date, ...headers } = trpcClientHeaders;
  const init = {
    credentials: 'same-origin',
    headers: { ...headers, [PAGE_ROUTE_HEADER]: '/generate' },
  };
  return (
    `(function(){try{` +
    `var s=localStorage.getItem(${scriptJson(GENERATION_FILTERS_STORAGE_KEY)});` +
    `if(s){var f=JSON.parse(s);if(!f||typeof f!=="object")return;` +
    `for(var k in f){var v=f[k];if(v==null)continue;` +
    `if(k==="sort"&&v===${scriptJson(GenerationSort.Newest)})continue;return}}` +
    `var o=${scriptJson(init)};o.headers["x-client-date"]=String(Date.now());` +
    `window[${scriptJson(GENERATOR_QUEUE_EARLY_GLOBAL)}]={key:${scriptJson(
      generatorQueueInputKey(input)
    )},` +
    `response:fetch(${scriptJson(generatorQueueEarlyUrl(input))},o)` +
    `.then(function(r){return r.ok?r.json():null})` +
    (imagePreload ? `.then(${PRELOAD_STEP})` : '') +
    `.catch(function(){return null})}` +
    `}catch(e){}})()`
  );
}

/**
 * The `<head>` script `_document` renders for these page props: the early request when /generate's
 * `getServerSideProps` asked for it (`generatorQueueEarly: true`), with the image preload when it
 * also asked for that (`generatorQueueImagePreload: true`), otherwise none.
 */
export function generatorQueueEarlyHeadScript(
  pageProps: { generatorQueueEarly?: unknown; generatorQueueImagePreload?: unknown } | undefined
): string | null {
  if (pageProps?.generatorQueueEarly !== true) return null;
  return generatorQueueEarlyScript({
    imagePreload: pageProps.generatorQueueImagePreload === true,
  });
}

/** A first page the Queue can render: its `items` list, and a `nextCursor` if any. */
function isQueuePage(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const { items, nextCursor } = data as { items?: unknown; nextCursor?: unknown };
  return (
    Array.isArray(items) &&
    (nextCursor == null || typeof nextCursor === 'string' || typeof nextCursor === 'number')
  );
}

/**
 * Takes the inline script's request for `input`, once: the first page's data, or `undefined` when
 * the request failed or its answer is not a page. Returns nothing (and leaves no request behind)
 * when the script sent none or sent it for another input.
 */
export function takeGeneratorQueueEarly(
  input: Record<string, unknown>
): Promise<unknown> | undefined {
  if (typeof window === 'undefined') return;
  const early = window[GENERATOR_QUEUE_EARLY_GLOBAL];
  if (!early) return;
  delete window[GENERATOR_QUEUE_EARLY_GLOBAL];
  if (early.key !== generatorQueueInputKey(input)) return;
  return early.response.then(
    (body) => {
      const data = (body as { result?: { data?: unknown } } | null)?.result?.data;
      if (data === undefined) return undefined;
      const page: unknown = clientTransformer.output.deserialize(data);
      return isQueuePage(page) ? page : undefined;
    },
    () => undefined
  );
}

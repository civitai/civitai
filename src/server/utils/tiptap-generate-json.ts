import type { Extensions } from '@tiptap/core';
import { getSchema } from '@tiptap/core';
import type { ParseOptions, Schema } from '@tiptap/pm/model';
import { DOMParser as PMDOMParser } from '@tiptap/pm/model';
import type { IOptionalBrowserSettings } from 'happy-dom';
import { Window } from 'happy-dom';
import { LRUCache } from 'lru-cache';

// `generateJSON` from `@tiptap/html/server`, parsing in a window that loads nothing. Server-side
// parse must not fetch remote resources: a default happy-dom window starts loading every
// `<iframe src>` and stylesheet `<link>`, and tiptap's `close()` cancels them only after connecting.
const settings = {
  disableIframePageLoading: true,
  disableCSSFileLoading: true,
  disableJavaScriptFileLoading: true,
  disableJavaScriptEvaluation: true,
  disableComputedStyleRendering: true,
  navigation: {
    disableMainFrameNavigation: true,
    disableChildFrameNavigation: true,
    disableChildPageNavigation: true,
  },
  fetch: {
    // Answers any request a flag above misses before it reaches the network.
    interceptor: {
      beforeAsyncRequest: async ({ window }) => new window.Response(null, { status: 204 }),
    },
  },
} satisfies IOptionalBrowserSettings;

export function createParserWindow() {
  return new Window({ settings });
}

type TiptapDoc = Record<string, any>;

/**
 * What `generateJSON` keeps per extension list: the schema (ProseMirror caches its `DOMParser` on
 * it), and the docs already parsed with it. Building the schema and its parser takes longer than
 * parsing a short body. A doc is a pure function of the HTML and the extensions, so a kept one is
 * never stale and never differs between viewers. The docs are bounded by count and by the total
 * length of their JSON, which tracks what a kept doc holds in memory far better than the length of its
 * HTML (markup-heavy HTML such as empty paragraphs or table cells parses to many times its own length).
 */
type Parsed = { schema: Schema; docs: LRUCache<string, TiptapDoc> };
const parsedByExtensions = new WeakMap<Extensions, Parsed>();

function parsedFor(extensions: Extensions): Parsed {
  let parsed = parsedByExtensions.get(extensions);
  if (!parsed) {
    parsed = {
      schema: getSchema(extensions),
      docs: new LRUCache<string, TiptapDoc>({
        max: 200,
        maxSize: 2_000_000,
        sizeCalculation: (doc) => Math.max(1, JSON.stringify(doc).length),
      }),
    };
    parsedByExtensions.set(extensions, parsed);
  }
  return parsed;
}

export function generateJSON(
  html: string,
  extensions: Extensions,
  options?: ParseOptions
): TiptapDoc {
  const { schema, docs } = parsedFor(extensions);
  // Every caller gets its own copy, on a hit and on a miss alike: callers change the doc they get, and
  // a freshly parsed doc shares objects with the kept schema (a node built without explicit attrs
  // holds its type's default attrs object), so changing one in place would change every later parse.
  const kept = options ? undefined : docs.get(html);
  if (kept) return copyDoc(kept);
  const doc = parseDoc(html, schema, options);
  let copy: TiptapDoc;
  try {
    copy = copyDoc(doc);
  } catch {
    // Not plain data (an attribute holding a class instance): nothing is kept, and the doc is parsed
    // with a schema of its own, as every call did before the schema was kept.
    return parseDoc(html, getSchema(extensions), options);
  }
  // The parsed doc itself is kept: only copies of it ever leave this module.
  if (!options) docs.set(html, doc);
  return copy;
}

/**
 * A deep copy of a parsed doc that keeps each object's prototype. ProseMirror builds `attrs` with
 * none, and a serializer that encodes prototypes (devalue does) writes the two differently, so
 * `structuredClone`, which gives every copy `Object.prototype`, would change what a kept doc
 * serializes to. Throws on any object other than an array or a plain or null-prototype object.
 * Objects a parse shares (one mark across several text nodes) become separate copies: the data is
 * the same, but a serializer that dedupes references (devalue) writes them out more than once.
 */
function copyDoc<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copyDoc) as T;
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) throw new Error('not plain data');
  const copy = Object.create(proto);
  for (const key of Object.keys(value))
    copy[key] = copyDoc((value as Record<string, unknown>)[key]);
  return copy;
}

function parseDoc(html: string, schema: Schema, options?: ParseOptions): TiptapDoc {
  const localWindow = createParserWindow();
  try {
    const doc = new localWindow.DOMParser().parseFromString(
      `<!DOCTYPE html><html><body>${html}</body></html>`,
      'text/html'
    );
    if (!doc) throw new Error('Failed to parse HTML string');
    return PMDOMParser.fromSchema(schema)
      .parse(doc.body as unknown as globalThis.Node, options)
      .toJSON();
  } finally {
    localWindow.happyDOM.abort();
    localWindow.happyDOM.close();
  }
}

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
 * length of their HTML.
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
        sizeCalculation: (_doc, html) => Math.max(1, html.length),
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
  // A copy each time, kept and returned: callers change the doc they get.
  const kept = options ? undefined : docs.get(html);
  if (kept) return copyDoc(kept);
  const doc = parseDoc(html, schema, options);
  if (!options) {
    try {
      docs.set(html, copyDoc(doc));
    } catch {
      // Not plain data (an attribute holding a class instance): parsed again next time.
    }
  }
  return doc;
}

/**
 * A deep copy of a parsed doc that keeps each object's prototype. ProseMirror builds `attrs` with
 * none, and a serializer that encodes prototypes (devalue does) writes the two differently, so
 * `structuredClone`, which gives every copy `Object.prototype`, would change what a kept doc
 * serializes to. Throws on any object other than an array or a plain or null-prototype object.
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

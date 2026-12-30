/**
 * Reads the `knowledge.civitai.com` namespace on Civitai's registry: what CivBot answers from (in the main
 * app's browser) and what the moderator page reads back after a save to tell whether it went live.
 */

export const KNOWLEDGE_NAMESPACE = 'knowledge.civitai.com';
export const KNOWLEDGE_DOCUMENT_URN = new RegExp(
  `^urn:${KNOWLEDGE_NAMESPACE}:documents/[a-z0-9][a-z0-9-]*$`
);

export const knowledgeSchema = (name: string) => `urn:schema:${KNOWLEDGE_NAMESPACE}:${name}@v1`;
export const knowledgeDocumentUrn = (id: string) => `urn:${KNOWLEDGE_NAMESPACE}:documents/${id}`;
export const knowledgePersonaUrn = (id: string) => `urn:${KNOWLEDGE_NAMESPACE}:personas/${id}`;

export interface RegistryPersona {
  name: string;
  prompt: string;
  sitePrompts?: Record<string, string>;
  examples?: string[];
}

export interface RegistryDocument {
  title: string;
  body: string;
  url?: string;
  sites?: string[];
}

export interface RegistryMatch {
  document: string;
  title: string;
  score: number;
}

/** The registry most deployments read: `CIVBOT_KNOWLEDGE_REGISTRY_URL` / `NEXT_PUBLIC_KNOWLEDGE_REGISTRY_URL` override it. */
export const DEFAULT_KNOWLEDGE_REGISTRY = 'https://registry-exp.civitai.com';

const KNOWLEDGE_READ_PARAMS: Record<string, string> = {
  schema: `urn:schema:${KNOWLEDGE_NAMESPACE}:`,
  urn: `urn:${KNOWLEDGE_NAMESPACE}:`,
  view: `urn:${KNOWLEDGE_NAMESPACE}:view/`,
  view_args: '',
};

/**
 * The query of a registry read a same-origin relay may forward: one schema, urn or view of the
 * knowledge namespace and nothing else, or null. The registry sends browsers no CORS headers, so
 * CivBot's reads go through the app's own server.
 */
export function knowledgeReadParams(query: Iterable<[string, string]>): URLSearchParams | null {
  const forwarded = new URLSearchParams();
  for (const [key, value] of query) {
    const prefix = KNOWLEDGE_READ_PARAMS[key];
    if (prefix === undefined || !value.startsWith(prefix)) return null;
    forwarded.set(key, value);
  }
  return forwarded.has('schema') ? forwarded : null;
}

export function createKnowledgeRegistry(baseUrl: string, fetcher: typeof fetch = fetch) {
  const registry = baseUrl.replace(/\/$/, '');

  /** The bodies a registry answers with: up to `live`, or all of it when the stream ends by itself, as a view's does. */
  async function read(request: Record<string, string>, signal?: AbortSignal): Promise<unknown[]> {
    const closing = new AbortController();
    signal?.addEventListener('abort', () => closing.abort(), { once: true });
    const response = await fetcher(`${registry}/subscribe?${new URLSearchParams(request)}`, {
      signal: closing.signal,
    });
    if (!response.ok || !response.body)
      throw new Error(`The registry answered ${response.status}.`);

    const bodies: unknown[] = [];
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    try {
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        const events = (pending + part.value).split(/\r?\n\r?\n/);
        pending = events.pop()!;
        for (const event of events) {
          const name = /^event: (.*)$/m.exec(event)?.[1];
          if (name === 'live' || name === 'end') return bodies;
          if (name === 'upsert')
            bodies.push(
              (JSON.parse(/^data: (.*)$/m.exec(event)![1]!) as { entity: { body: unknown } }).entity
                .body
            );
        }
      }
      return bodies;
    } finally {
      closing.abort();
    }
  }

  return {
    read,
    search: (query: { q: string; site: string; limit?: number }, signal?: AbortSignal) =>
      read(
        {
          schema: knowledgeSchema('match'),
          view: `urn:${KNOWLEDGE_NAMESPACE}:view/search`,
          view_args: JSON.stringify(query),
        },
        signal
      ) as Promise<RegistryMatch[]>,
    document: async (urn: string, signal?: AbortSignal) =>
      ((await read({ schema: knowledgeSchema('document'), urn }, signal)) as RegistryDocument[])[0],
    persona: async (id: string, signal?: AbortSignal) =>
      (
        (await read(
          { schema: knowledgeSchema('persona'), urn: knowledgePersonaUrn(id) },
          signal
        )) as RegistryPersona[]
      )[0],
  };
}

export type KnowledgeRegistry = ReturnType<typeof createKnowledgeRegistry>;

// ---------------------------------------------------------------------------------------------
// How CivBot answers: its model, its knowledge tools and its persona prompt. The site's chat and the
// moderator app's test chat both build CivBot from these, so a test there is a test of the real thing.
// ---------------------------------------------------------------------------------------------

/** The orchestrator chat model CivBot replies with. */
export const CIVBOT_CHAT_MODEL = 'civitai/qwen3.8';

/** A tool in `<civitai-chat>`'s shape (`ChatTool`), without importing the element here. */
export interface KnowledgeTool {
  description: string;
  inputSchema: Record<string, unknown>;
  activity?: string;
  execute(input: Record<string, unknown>, context: { signal: AbortSignal }): unknown;
}

export interface Voice {
  name: string;
  prompt: string;
  questions: string[];
}

export const knowledgeInstructions = (site: string) =>
  `The user is on ${site}. For a question about Civitai itself (accounts, Buzz, memberships, rules, how a feature works), call search_knowledge before you answer and answer from what it returns, with a result's url as a link; read a document in full with get_document when its summary is not enough. When nothing relevant comes back, say you don't know.`;

export function knowledgeTools(
  registry: KnowledgeRegistry,
  site: string
): Record<'search_knowledge' | 'get_document', KnowledgeTool> {
  return {
    search_knowledge: {
      description:
        "Searches Civitai's help documents for this site. Returns the best matches with a summary and the passage that matched.",
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'What to look for, in plain words.' } },
        required: ['query'],
      },
      activity: 'Searching the help documents',
      execute: ({ query }, { signal }) => registry.search({ q: String(query), site }, signal),
    },
    get_document: {
      description: 'Reads one help document in full, by the `document` a search result named.',
      inputSchema: {
        type: 'object',
        properties: {
          document: { type: 'string', description: 'The `document` value of a search result.' },
        },
        required: ['document'],
      },
      activity: 'Reading a help document',
      execute: async ({ document }, { signal }) => {
        const urn = String(document);
        if (!KNOWLEDGE_DOCUMENT_URN.test(urn))
          throw new Error('That is not a document from a search result.');
        const found = await registry.document(urn, signal);
        if (!found) throw new Error('That document no longer exists.');
        if (found.sites?.length && !found.sites.includes(site))
          throw new Error('That document does not apply to this site.');
        return { title: found.title, url: found.url, body: found.body };
      },
    },
  };
}

/** The titles of help documents about `about`, as questions to offer; none when the search fails. */
export async function relatedQuestions(
  registry: KnowledgeRegistry,
  about: string,
  site: string,
  signal?: AbortSignal
): Promise<string[]> {
  const matches = await registry.search({ q: about, site, limit: 3 }, signal).catch(() => []);
  // The view merges two rankings by place; only a document in both passes the top place of one.
  return matches.filter(({ score }) => score > 1 / 60).map(({ title }) => title);
}

export async function loadVoice(
  registry: KnowledgeRegistry,
  persona: string,
  site: string
): Promise<Voice> {
  const found = await registry.persona(persona);
  if (!found) throw new Error(`There is no persona '${persona}'.`);
  const { name, prompt, sitePrompts, examples } = found;
  return {
    name,
    prompt: [prompt, sitePrompts?.[site]].filter(Boolean).join('\n\n'),
    questions: examples ?? [],
  };
}

/** The assistant's rules with the persona in front, in place of their opening as a creative helper. */
export function speakingAs(voice: Voice, rules: string): string {
  const afterIntroduction = rules.indexOf('\n\n');
  return [
    voice.prompt,
    'People come to you with questions about Civitai, to get around the site, and to make pictures, videos, music and voices or edit their own photos, without learning any of the technical side. Keep the voice above in everything you say; what follows is how you work.',
    afterIntroduction < 0 ? rules : rules.slice(afterIntroduction + 2),
  ].join('\n\n');
}

import type { ChatTool } from '@civitai/components-chat/civitai-chat';
import { env } from '~/env/client';

// As civitai-chat-app's src/knowledge.ts, until @civitai/components-chat carries it for both.

interface Persona {
  name: string;
  prompt: string;
  sitePrompts?: Record<string, string>;
  examples?: string[];
}

interface KnowledgeDocument {
  title: string;
  body: string;
  url?: string;
  sites?: string[];
}

export interface Voice {
  name: string;
  prompt: string;
  questions: string[];
}

const NAMESPACE = 'knowledge.civitai.com';
const DOCUMENT_URN = new RegExp(`^urn:${NAMESPACE}:documents/[a-z0-9][a-z0-9-]*$`);
const REGISTRY = (
  env.NEXT_PUBLIC_KNOWLEDGE_REGISTRY_URL || 'https://registry-exp.civitai.com'
).replace(/\/$/, '');
const schema = (name: string) => `urn:schema:${NAMESPACE}:${name}@v1`;

/** The bodies a registry answers with: up to `live`, or all of it when the stream ends by itself, as a view's does. */
async function read(request: Record<string, string>, signal?: AbortSignal): Promise<unknown[]> {
  const closing = new AbortController();
  signal?.addEventListener('abort', () => closing.abort(), { once: true });
  const response = await fetch(`${REGISTRY}/subscribe?${new URLSearchParams(request)}`, {
    signal: closing.signal,
  });
  if (!response.ok || !response.body) throw new Error(`The registry answered ${response.status}.`);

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

export const knowledgeInstructions = (site: string) =>
  `The user is on ${site}. For a question about Civitai itself (accounts, Buzz, memberships, rules, how a feature works), call search_knowledge before you answer and answer from what it returns, with a result's url as a link; read a document in full with get_document when its summary is not enough. When nothing relevant comes back, say you don't know.`;

export function knowledgeTools(site: string): Record<string, ChatTool> {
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
      execute: ({ query }, { signal }) =>
        read(
          {
            schema: schema('match'),
            view: `urn:${NAMESPACE}:view/search`,
            view_args: JSON.stringify({ q: String(query), site }),
          },
          signal
        ),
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
        if (!DOCUMENT_URN.test(urn))
          throw new Error('That is not a document from a search result.');
        const [found] = (await read(
          { schema: schema('document'), urn },
          signal
        )) as KnowledgeDocument[];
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
  about: string,
  site: string,
  signal?: AbortSignal
): Promise<string[]> {
  const matches = (await read(
    {
      schema: schema('match'),
      view: `urn:${NAMESPACE}:view/search`,
      view_args: JSON.stringify({ q: about, site, limit: 3 }),
    },
    signal
  ).catch(() => [])) as { title: string; score: number }[];
  // The view merges two rankings by place; only a document in both passes the top place of one.
  return matches.filter(({ score }) => score > 1 / 60).map(({ title }) => title);
}

export async function loadVoice(persona: string, site: string): Promise<Voice> {
  const [found] = (await read({
    schema: schema('persona'),
    urn: `urn:${NAMESPACE}:personas/${persona}`,
  })) as Persona[];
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

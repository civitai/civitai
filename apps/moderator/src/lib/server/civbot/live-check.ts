import {
  createKnowledgeRegistry,
  knowledgeDocumentUrn,
  type RegistryDocument,
  type RegistryPersona,
} from '@civitai/shared/civbot-knowledge';
import { KNOWLEDGE_SITES } from '@civitai/shared/civbot';
import { env } from '$env/dynamic/private';
import { logToAxiom } from '../axiom';

const POLL_MS = 5_000;
const DEADLINE_MS = 2 * 60_000;
const READ_TIMEOUT_MS = 10_000;

export type LiveExpectation =
  | { deleted: true }
  | { deleted: false; title: string; body: string; sites: string[]; url?: string };

const sameSites = (a: readonly string[] = [], b: readonly string[] = []) =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

/** Whether the registry's read-back is the version just saved (or, for a delete, nothing at all). */
export function registryMatches(
  expected: LiveExpectation,
  found: RegistryDocument | undefined
): boolean {
  if (expected.deleted) return !found;
  return (
    !!found &&
    found.title.trim() === expected.title.trim() &&
    found.body.trim() === expected.body.trim() &&
    sameSites(found.sites, expected.sites) &&
    (found.url ?? '') === (expected.url ?? '')
  );
}

/** `found` is null when that site's search failed, so nothing was checked there. */
export type SiteResult = { site: string; expected: boolean; found: boolean | null };

export type LiveCheckResult =
  | { live: true; sites: SiteResult[] }
  | { live: false; deleted: boolean };

/** True only when the registry serves the saved version and search agrees with its sites everywhere. */
export const liveCheckPassed = (result: LiveCheckResult) =>
  result.live && result.sites.every((site) => site.found === site.expected);

const sitesWhere = (sites: SiteResult[], keep: (site: SiteResult) => boolean) =>
  sites
    .filter(keep)
    .map((site) => site.site)
    .join(' and ');

/** The sentence the page shows for a result. */
export function liveCheckSummary(result: LiveCheckResult): string {
  if (!result.live)
    return result.deleted
      ? 'Still in the registry after 2 minutes: it may be serving a cached copy.'
      : "Not live: the registry skipped it or hasn't picked it up.";
  if (!result.sites.length) return 'Removed from the registry.';
  const unchecked = sitesWhere(result.sites, (site) => site.found === null);
  if (unchecked)
    return `In the registry, but search failed on ${unchecked}, so it wasn't checked there.`;
  const extra = sitesWhere(result.sites, (site) => !!site.found && !site.expected);
  const missing = sitesWhere(result.sites, (site) => !site.found && site.expected);
  if (extra || missing) {
    const disagreements = [
      extra && `found on ${extra}, where it shouldn't be`,
      missing && `not found on ${missing}, where it should be`,
    ].filter(Boolean);
    return `In the registry, but search disagrees with its sites: ${disagreements.join('; ')}.`;
  }
  const on = sitesWhere(result.sites, (site) => site.expected);
  const off = sitesWhere(result.sites, (site) => !site.expected);
  return off ? `Live on ${on}, not on ${off}.` : `Live on ${on}.`;
}

const registry = () =>
  createKnowledgeRegistry(env.CIVBOT_KNOWLEDGE_REGISTRY_URL || 'https://registry-exp.civitai.com');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads until `matches` holds, every 5 seconds for up to about 2 minutes; false when it never did. */
async function pollUntil<T>(
  read: (signal: AbortSignal) => Promise<T>,
  matches: (found: T) => boolean,
  what: string
): Promise<boolean> {
  const deadline = Date.now() + DEADLINE_MS;
  for (;;) {
    try {
      if (matches(await read(AbortSignal.timeout(READ_TIMEOUT_MS)))) return true;
    } catch (error) {
      void logToAxiom({
        name: 'civbot-live-check',
        type: 'warning',
        message: `registry read failed: ${what}`,
        details: { error: error instanceof Error ? error.message : String(error) },
      });
    }
    if (Date.now() + POLL_MS > deadline) return false;
    await sleep(POLL_MS);
  }
}

/**
 * Polls the registry until it serves the saved version of the document (or none, after a delete), then
 * checks site search: found on the document's sites and absent on the others.
 */
export async function checkDocumentLive(
  id: string,
  expected: LiveExpectation
): Promise<LiveCheckResult> {
  const knowledge = registry();
  const urn = knowledgeDocumentUrn(id);
  const served = await pollUntil(
    (signal) => knowledge.document(urn, signal),
    (found) => registryMatches(expected, found),
    urn
  );
  if (!served) return { live: false, deleted: expected.deleted };
  if (expected.deleted) return { live: true, sites: [] };

  const sites = await Promise.all(
    KNOWLEDGE_SITES.map(async (site): Promise<SiteResult> => {
      const matches = await knowledge
        .search({ q: expected.title, site, limit: 10 }, AbortSignal.timeout(READ_TIMEOUT_MS))
        .catch(() => null);
      return {
        site,
        expected: !expected.sites.length || expected.sites.includes(site),
        found: matches ? matches.some((match) => match.document === urn) : null,
      };
    })
  );
  return { live: true, sites };
}

export type PersonaExpectation = {
  name: string;
  prompt: string;
  examples: string[];
  /** Site prompts by host; an empty string expects none for that host. */
  sitePrompts: Record<string, string>;
};

export function registryPersonaMatches(
  expected: PersonaExpectation,
  found: RegistryPersona | undefined
): boolean {
  if (!found) return false;
  if (found.name.trim() !== expected.name.trim()) return false;
  if (found.prompt.trim() !== expected.prompt.trim()) return false;
  if ((found.examples ?? []).join('\n') !== expected.examples.join('\n')) return false;
  return Object.entries(expected.sitePrompts).every(
    ([host, prompt]) => (found.sitePrompts?.[host] ?? '').trim() === prompt.trim()
  );
}

/** Polls the registry until it serves the saved persona, site prompts included. */
export async function checkPersonaLive(id: string, expected: PersonaExpectation): Promise<boolean> {
  const knowledge = registry();
  return pollUntil(
    (signal) => knowledge.persona(id, signal),
    (found) => registryPersonaMatches(expected, found),
    `persona ${id}`
  );
}

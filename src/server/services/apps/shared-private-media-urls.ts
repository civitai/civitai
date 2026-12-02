import { env as clientEnv } from '~/env/client';
import { env } from '~/env/server';
import { ORCHESTRATOR_HOSTNAME_PATTERN } from '~/server/common/constants';
import { ORCHESTRATOR_PROXY_HOST } from '~/server/orchestrator/region-proxy';
import { KNOWN_ORCHESTRATOR_HOSTS } from '~/server/services/orchestrator/trusted-blob-url';
import { stripInvisible } from '@civitai/shared/confusable-fold';
import { isConsumerBlobUrl, parseJobAssetUrl } from '~/shared/orchestrator/blob-url';

function configuredHostname(value: string | undefined) {
  if (!value) return undefined;
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/\.$/, '');
    // A bare name (`localhost`) or an IP would refuse ordinary text that mentions it.
    if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) return undefined;
    return host;
  } catch {
    return undefined;
  }
}

function orchestratorHostnames(): string[] {
  const configured = [env.ORCHESTRATOR_ENDPOINT, clientEnv.NEXT_PUBLIC_ORCHESTRATOR_ENDPOINT]
    .map(configuredHostname)
    .filter((h): h is string => !!h);
  return [...new Set([...configured, ...KNOWN_ORCHESTRATOR_HOSTS, ORCHESTRATOR_PROXY_HOST])];
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Decodes each valid `%XX` on its own, so one stray `%` elsewhere cannot stop the decode. */
const decodePercents = (s: string) =>
  s.replace(/%([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** What a URL parser makes of the text: compatibility forms folded, dot segments resolved. */
function asParserReadsIt(s: string) {
  let out = s
    // URL parsers drop ASCII tab and newlines anywhere in a URL.
    .replace(/[\t\n\r]/g, '')
    .normalize('NFKC')
    .replace(/[。．｡]/g, '.')
    .toLowerCase();
  for (let i = 0; i < 16; i++) {
    const next = out.replace(/\/\.(?=\/)/g, '').replace(/\/(?!\.\.\/)[^/\s]+\/\.\.(?=\/)/, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

function namesOrchestratorMedia(text: string, hosts: RegExp[]) {
  return isConsumerBlobUrl(text) || !!parseJobAssetUrl(text) || hosts.some((h) => h.test(text));
}

function hostPatterns(): RegExp[] {
  return [...orchestratorHostnames().map(escapeRegex), ORCHESTRATOR_HOSTNAME_PATTERN].map(
    (h) => new RegExp(`(^|[^a-z0-9-])${h}($|[^a-z0-9-])`)
  );
}

function matches(raw: string, hosts: RegExp[]): boolean {
  let current = stripInvisible(raw);
  for (let pass = 0; pass < 8; pass++) {
    if (namesOrchestratorMedia(asParserReadsIt(current), hosts)) return true;
    const next = decodePercents(current);
    if (next === current) return false;
    current = next;
  }
  return false;
}

/**
 * Whether `text` carries a link to orchestrator media: a consumer-blob or job-asset path, or any
 * orchestrator host. That media belongs to the viewer who uploaded or generated it and is not
 * for other viewers of an app's shared data. Public image CDN urls do not match.
 */
export function containsPrivateMediaUrl(raw: string): boolean {
  return matches(raw, hostPatterns());
}

/**
 * {@link containsPrivateMediaUrl} over every string and object key in a JSON value, each read as
 * stored. Never matches serialised JSON, whose escapes (`\n` for a newline) hide what a URL
 * parser would see. No walk cap: the caller's own size limit bounds the value.
 */
export function valueContainsPrivateMediaUrl(value: unknown): boolean {
  const hosts = hostPatterns();
  const stack: unknown[] = [value];
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === 'string') {
      if (matches(node, hosts)) return true;
    } else if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
    } else if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        if (matches(key, hosts)) return true;
        stack.push(child);
      }
    }
  }
  return false;
}

/**
 * A copy of a JSON value with orchestrator media links taken out, for a reader who may not see
 * them (shared data read by anyone but its user author): every string {@link
 * containsPrivateMediaUrl} matches becomes `""`, and every object entry whose KEY matches is
 * dropped. Untouched subtrees keep their identity, and `redacted` is false when nothing matched,
 * in which case `value` is the input itself. Recursion depth is the value's own nesting, which
 * the store's write limits bound.
 */
export function redactPrivateMediaUrls<T>(value: T): { value: T; redacted: boolean } {
  return privateMediaRedactor()(value);
}

export type PrivateMediaRedactor = <T>(value: T) => { value: T; redacted: boolean };

/**
 * {@link redactPrivateMediaUrls} with its host patterns built once, for a batch of reads (a list
 * or feed page) that would otherwise rebuild them per document.
 */
export function privateMediaRedactor(): PrivateMediaRedactor {
  const hosts = hostPatterns();
  return (value) => redactWith(value, hosts);
}

function redactWith<T>(value: T, hosts: RegExp[]): { value: T; redacted: boolean } {
  let redacted = false;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      if (!matches(node, hosts)) return node;
      redacted = true;
      return '';
    }
    if (Array.isArray(node)) {
      let out: unknown[] | undefined;
      node.forEach((child, i) => {
        const next = walk(child);
        if (next !== child) (out ??= node.slice())[i] = next;
      });
      return out ?? node;
    }
    if (node && typeof node === 'object') {
      let changed = false;
      const entries: [string, unknown][] = [];
      for (const [key, child] of Object.entries(node)) {
        if (matches(key, hosts)) {
          redacted = changed = true;
          continue;
        }
        const next = walk(child);
        if (next !== child) changed = true;
        entries.push([key, next]);
      }
      // fromEntries defines own properties, so a `__proto__` key stays data.
      return changed ? Object.fromEntries(entries) : node;
    }
    return node;
  };
  const out = walk(value) as T;
  return { value: out, redacted };
}

/** {@link redactPrivateMediaUrls} for one text field: `""` when it names orchestrator media. */
export function redactPrivateMediaText<T extends string | null | undefined>(text: T): T | '' {
  return typeof text === 'string' && containsPrivateMediaUrl(text) ? '' : text;
}

/**
 * Letters and digits that only an orchestrator host or a consumer media path spells: every host
 * {@link containsPrivateMediaUrl} knows, configured ones included, with its punctuation dropped.
 */
function mediaOrderTokens(): string[] {
  const hosts = orchestratorHostnames().map((h) => h.replace(/[^a-z0-9]/g, ''));
  return [...new Set(['orchestration', 'consumerblobs', 'consumerjobs', ...hosts])];
}

/**
 * Whether `text`, used as a keyset bound or a prefix, could sort next to a string that names
 * orchestrator media: {@link containsPrivateMediaUrl}, or its letters and digits, folded, spell
 * an orchestrator host or a consumer media path. A linguistic collation orders mostly by letters
 * and digits, and a cut-off media path is not a whole URL, so neither is caught by the exact
 * test. Wider than that test on purpose: a cursor or prefix it flags is sealed or refused, never
 * served in the clear.
 */
export function mayOrderNearPrivateMediaUrl(raw: string): boolean {
  if (containsPrivateMediaUrl(raw)) return true;
  const tokens = mediaOrderTokens();
  let current = stripInvisible(raw);
  for (let pass = 0; pass < 8; pass++) {
    const letters = asParserReadsIt(current).replace(/[^a-z0-9]/g, '');
    if (tokens.some((t) => letters.includes(t))) return true;
    const next = decodePercents(current);
    if (next === current) return false;
    current = next;
  }
  return false;
}

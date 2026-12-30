/**
 * CivBot's runtime switches and the knowledge files moderators edit. The moderator app writes both (the
 * `KeyValue` row and commits to the knowledge repo); the main app reads the switches and gates CivBot's
 * tools with them. One module, so the two apps never disagree on a key, a tool's capability or a file's shape.
 */

export const CIVBOT_SETTINGS_KEY = 'civbot:capabilities';

/** The daily Buzz limit CivBot's consent starts with; the user can change it under connected apps. */
export const CIVBOT_DAILY_BUZZ_CAP = 1000;

/** `<civitai-chat>` refuses to start without `ai:write:budgeted`; every OAuth token also carries `UserRead`. */
export const CIVBOT_SCOPES = ['ai:write:budgeted'] as const;

const CHAT_TOKEN_SCOPES: ReadonlySet<string> = new Set([...CIVBOT_SCOPES, 'user:read:self']);

/** Nothing can widen the chat's token mid-session, so a scope it does not already hold is refused. */
export function civBotHoldsScopes(scopes: readonly string[]): boolean {
  return scopes.every((scope) => CHAT_TOKEN_SCOPES.has(scope));
}

export const CIVBOT_CAPABILITIES = ['posting', 'modelCreation', 'generation', 'training'] as const;
export type CivBotCapability = (typeof CIVBOT_CAPABILITIES)[number];

export const CIVBOT_CAPABILITY_LABELS: Record<CivBotCapability, string> = {
  posting: 'Posting images',
  modelCreation: 'Publishing models',
  generation: 'Generation',
  training: 'Training',
};

/** Shown on CivBot's start screen, before the first message. */
export const CIVBOT_AI_DISCLOSURE =
  'CivBot is an AI assistant, not a person. It can make mistakes.';

type ChatEvents = {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
};

/**
 * Calls `onChange` with whether the open `<civitai-chat>` has no messages yet: a chat opened unsaved is
 * new, and a chat is saved only after its first message. Returns the unsubscribe.
 */
export function watchChatEmpty(chat: ChatEvents, onChange: (empty: boolean) => void): () => void {
  const changed = (event: Event) =>
    onChange(!(event as CustomEvent<{ saved?: boolean }>).detail?.saved);
  const sent = () => onChange(false);
  chat.addEventListener('chat-change', changed);
  chat.addEventListener('before-send', sent);
  return () => {
    chat.removeEventListener('chat-change', changed);
    chat.removeEventListener('before-send', sent);
  };
}

/** The variant a rule of the Flipt variant flag `civbot` serves to turn CivBot on. */
export const CIVBOT_FLIPT_ON_VARIANT = 'on';
export const CIVBOT_MODERATORS_SEGMENT = 'moderators';
export const CIVBOT_TESTERS_SEGMENT = 'testers';

/** Which of the users the `civbot` flag is on for may use CivBot, by the segment of the rule that matched. */
export const CIVBOT_AUDIENCES = ['mods', 'testers', 'everyone'] as const;
export type CivBotAudience = (typeof CIVBOT_AUDIENCES)[number];

export const CIVBOT_AUDIENCE_LABELS: Record<CivBotAudience, string> = {
  mods: 'Mods only',
  testers: 'Testers (the testers segment in Flipt) and mods',
  everyone: 'Everyone the civbot flag is on for',
};

/** Audiences moderators cannot pick yet, and why. */
export const CIVBOT_UNAVAILABLE_AUDIENCES: Partial<Record<CivBotAudience, string>> = {
  everyone: 'Needs chat messages to be checked first.',
};

/** The segments whose `civbot` rule lets a user in, per audience; `null` admits any rule's match. */
export const CIVBOT_AUDIENCE_SEGMENTS: Record<CivBotAudience, readonly string[] | null> = {
  mods: [CIVBOT_MODERATORS_SEGMENT],
  testers: [CIVBOT_MODERATORS_SEGMENT, CIVBOT_TESTERS_SEGMENT],
  everyone: null,
};

export type CivBotSettings = {
  /** The brake: only an explicit `true` lets users in, so a missing or broken row keeps CivBot off. */
  enabled: boolean;
  /** Missing or unknown reads as `mods`, the narrowest; `everyone` reads as `testers` until it is offered. */
  audience: CivBotAudience;
  capabilities: Record<CivBotCapability, boolean>;
};

function parseAudience(stored: unknown): CivBotAudience {
  if (!(CIVBOT_AUDIENCES as readonly unknown[]).includes(stored)) return 'mods';
  // Not offered yet (CIVBOT_UNAVAILABLE_AUDIENCES): drop this line when it is.
  if (stored === 'everyone') return 'testers';
  return stored as CivBotAudience;
}

/** A capability is on only when stored as `true`; anything missing or malformed reads as off. */
export function parseCivBotSettings(raw: unknown): CivBotSettings {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    enabled: value.civbot === true,
    audience: parseAudience(value.audience),
    capabilities: Object.fromEntries(
      CIVBOT_CAPABILITIES.map((key) => [key, value[key] === true])
    ) as Record<CivBotCapability, boolean>,
  };
}

/** The stored value for `next`, keeping keys this version doesn't know, so a mixed-version deploy drops nothing. */
export function serializeCivBotSettings(
  next: CivBotSettings,
  stored: unknown
): Record<string, unknown> {
  const kept = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  return { ...kept, civbot: next.enabled, audience: next.audience, ...next.capabilities };
}

/**
 * Every tool a page registers for CivBot, and the capability that has to be on for it to run (`null` reads
 * only). Registrations take their name from here, so a tool can't be added without deciding its gate.
 */
export const CIVBOT_TOOLS = {
  get_current_page: null,
  go_to_page: null,
  search_site: null,
  list_my_generations: null,
  get_post_draft: null,
  open_generator: 'generation',
  start_post: 'posting',
  fill_post_draft: 'posting',
  publish_post: 'posting',
} as const satisfies Record<string, CivBotCapability | null>;
export type CivBotToolName = keyof typeof CIVBOT_TOOLS;

/** The capabilities some tool needs today: only these are shown to users, so an empty switch advertises nothing. */
export const CIVBOT_CAPABILITIES_WITH_TOOLS: readonly CivBotCapability[] =
  CIVBOT_CAPABILITIES.filter((capability) =>
    (Object.values(CIVBOT_TOOLS) as (CivBotCapability | null)[]).includes(capability)
  );

/** What CivBot is told when capabilities are off, so it says so instead of trying. */
export function civBotOffInstructions(capabilities: Record<CivBotCapability, boolean>): string {
  const off = CIVBOT_CAPABILITIES.filter((capability) => !capabilities[capability]);
  if (!off.length) return '';
  return `Turned off in CivBot right now: ${off
    .map((capability) => CIVBOT_CAPABILITY_LABELS[capability].toLowerCase())
    .join(
      ', '
    )}. When the user asks for one of these, tell them it is turned off for now instead of trying.`;
}

/**
 * The site's main pages, for `go_to_page`: CivBot guessed paths without it (`/user/me` is not a
 * profile). `{username}` is the signed-in user's.
 */
export const CIVBOT_SITE_MAP: readonly (readonly [path: string, what: string])[] = [
  ['/', 'the home feed'],
  ['/generate', "the generator, with the user's queue and feed of everything they generated"],
  ['/models', 'browse models'],
  ['/models/create', 'upload and publish a model'],
  ['/models/train', 'train a LoRA'],
  ['/images', 'browse images'],
  ['/videos', 'browse videos'],
  ['/posts', 'browse posts'],
  ['/posts/create', 'make a new post'],
  ['/articles', 'browse articles'],
  ['/collections', 'browse collections'],
  ['/bounties', 'browse bounties'],
  ['/challenges', 'daily challenges'],
  ['/user/{username}', "the user's own profile"],
  ['/user/{username}/images', "the user's images"],
  ['/user/{username}/posts', "the user's posts, drafts included"],
  ['/user/{username}/models', "the user's models"],
  ['/user/{username}/collections', "the user's collections"],
  ['/user/account', 'account settings'],
  ['/user/notifications', 'notifications'],
  ['/user/buzz-dashboard', 'Buzz balance and history'],
  ['/user/membership', "the user's membership"],
  ['/user/vault', "the user's Vault"],
  ['/pricing', 'membership plans'],
  ['/purchase/buzz', 'buy Buzz'],
  ['/support', 'help and support'],
];

/** The site map in CivBot's instructions, with the signed-in user's own paths filled in. */
export function civBotSiteInstructions(username?: string | null): string {
  const pages = CIVBOT_SITE_MAP.filter(([path]) => !!username || !path.includes('{username}')).map(
    ([path, what]) => `- ${username ? path.replace('{username}', username) : path}: ${what}`
  );
  return [
    username
      ? `The signed-in user is ${username}; their profile is /user/${username}.`
      : 'The user is signed out.',
    'Pages you can take them to with go_to_page (a model, image or post has its own page under these, like /models/123):',
    ...pages,
  ].join('\n');
}

/** Orchestrator step types that train a model. */
export const CIVBOT_TRAINING_STEP_TYPES: ReadonlySet<string> = new Set([
  'training',
  'imageResourceTraining',
]);

/** Orchestrator step types that make or edit media, and the helper steps the generator runs beside them. */
export const CIVBOT_GENERATION_STEP_TYPES: ReadonlySet<string> = new Set([
  'aceStepAudio',
  'comfy',
  'composeMedia',
  'convertImage',
  'customComfy',
  'imageBackgroundRemoval',
  'imageGen',
  'imageToSvg',
  'imageUpscaler',
  'polyGen',
  'preprocessImage',
  'promptEnhancement',
  'textToImage',
  'textToSpeech',
  'videoBackgroundRemoval',
  'videoEnhancement',
  'videoGen',
  'videoInterpolation',
  'videoUpscaler',
]);

/**
 * Step types CivBot never runs as a raw orchestrator job, whatever the switches say. A training run goes
 * through the Training Studio's submit (its licence, trigger-word, mature-charge and duplicate checks,
 * and My trainings), and dataset labels through the Studio's free auto-labeller; these steps would charge
 * the user and skip all of that.
 */
export const CIVBOT_NEVER_RUN_STEP_TYPES: ReadonlySet<string> = new Set([
  ...CIVBOT_TRAINING_STEP_TYPES,
  'wdTagging',
  'mediaCaptioning',
  'audioCaptioning',
]);

/** Step types that read the user's own input (the composer's dictation), under no capability switch. */
export const CIVBOT_INPUT_STEP_TYPES: ReadonlySet<string> = new Set(['transcription']);

/** Built-in chat tools CivBot never uses: `caption_media` charges the user per call, as App Assistant's config notes. */
export const CIVBOT_NEVER_TOOLS: ReadonlySet<string> = new Set(['caption_media']);

/** Orchestrator tools CivBot leaves out: it does not search the web or read pages from it. */
export const CIVBOT_EXCLUDED_ORCHESTRATION_TOOLS: readonly string[] = ['web_search', 'fetch_page'];

/** CivBot's orchestrator MCP endpoint on the main app: generation goes through the site's checks. */
export const CIVBOT_MCP_ROUTE = '/api/assistant/mcp';

/** The MCP session and protocol headers a relay of CivBot's orchestrator MCP passes on, each way. */
export const CIVBOT_MCP_REQUEST_HEADERS: readonly string[] = [
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
];
export const CIVBOT_MCP_RESPONSE_HEADERS: readonly string[] = [
  'content-type',
  'mcp-session-id',
  'retry-after',
  'allow',
  'x-accel-buffering',
];

/** The orchestrator's job tools; their input names the steps they run. */
export const CIVBOT_JOB_TOOLS: ReadonlySet<string> = new Set(['run_step', 'run_workflow']);

/**
 * Every step type a job tool call would run: `run_step`'s `stepType`, or each of `run_workflow`'s
 * steps' `$type`. A call naming both fields is refused before this is read.
 */
export function jobStepTypes(tool: string, input: unknown): (string | undefined)[] {
  const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  if (tool === 'run_step') return [typeof args.stepType === 'string' ? args.stepType : undefined];
  const listed = args.steps as unknown;
  const steps = Array.isArray(listed) ? listed : (listed as { steps?: unknown } | undefined)?.steps;
  if (!Array.isArray(steps) || !steps.length) return [undefined];
  return steps.map((step) =>
    step && typeof (step as { $type?: unknown }).$type === 'string'
      ? (step as { $type: string }).$type
      : undefined
  );
}

export type CivBotToolDecision = { allow: true } | { refuse: string };

const folded = (types: ReadonlySet<string>): ReadonlySet<string> =>
  new Set([...types].map((type) => type.toLowerCase()));
const NEVER_RUN = folded(CIVBOT_NEVER_RUN_STEP_TYPES);
const INPUT = folded(CIVBOT_INPUT_STEP_TYPES);
const TRAINING = folded(CIVBOT_TRAINING_STEP_TYPES);
const GENERATION = folded(CIVBOT_GENERATION_STEP_TYPES);

const offMessage = (capability: CivBotCapability) =>
  `${CIVBOT_CAPABILITY_LABELS[capability]} is turned off in CivBot right now. Tell the user so; don't try another way.`;

/**
 * Whether CivBot may make this call. Tools outside the map and the job tools pass (the knowledge tools,
 * the orchestrator's lookups). Step types are compared ignoring case. A job step whose type is on
 * neither list runs only when generation and training are both on, so a new step type never slips past
 * an off switch.
 */
export function civBotToolDecision(
  name: string,
  input: unknown,
  capabilities: Record<CivBotCapability, boolean>
): CivBotToolDecision {
  if (name in CIVBOT_TOOLS) {
    const capability = CIVBOT_TOOLS[name as CivBotToolName];
    return capability && !capabilities[capability]
      ? { refuse: offMessage(capability) }
      : { allow: true };
  }
  if (CIVBOT_NEVER_TOOLS.has(name))
    return { refuse: `CivBot does not use ${name}: it charges the user for each call.` };
  if (!CIVBOT_JOB_TOOLS.has(name)) return { allow: true };
  const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  if ('stepType' in args && 'steps' in args)
    return { refuse: 'Call run_step with a stepType, or run_workflow with steps, not both.' };
  for (const type of jobStepTypes(name, input)) {
    const key = type?.toLowerCase();
    if (!key)
      return {
        refuse:
          'Give run_step a stepType, or each run_workflow step a $type, as get_input_schema names it.',
      };
    if (NEVER_RUN.has(key))
      return {
        refuse: `CivBot does not run ${type} jobs directly. Training starts from start_training, and dataset labels come from caption_training_images.`,
      };
    const needs: CivBotCapability[] =
      key && INPUT.has(key)
        ? []
        : key && TRAINING.has(key)
        ? ['training']
        : key && GENERATION.has(key)
        ? ['generation']
        : ['generation', 'training'];
    const off = needs.find((capability) => !capabilities[capability]);
    if (off) return { refuse: offMessage(off) };
  }
  return { allow: true };
}

// ---------------------------------------------------------------------------------------------
// Knowledge files: the repo's README is the spec (front matter between `---` lines, one `key: value` per
// line, values JSON-quoted as the existing files are, which the registry decodes).
// ---------------------------------------------------------------------------------------------

export const KNOWLEDGE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** The sites the editor offers by name; any other host a file lists is kept as it is. */
export const KNOWLEDGE_SITES = ['civitai.com', 'civitai.red'] as const;

export type KnowledgeDocument = {
  title: string;
  /** Empty means every site. */
  sites: string[];
  url?: string;
  source?: string;
  fetched?: string;
  tags: string[];
  body: string;
};

export type KnowledgePersona = {
  name: string;
  description?: string;
  examples: string[];
  prompt: string;
};

export type KnowledgeFileKind = 'document' | 'persona' | 'personaSite';

/** The repo path for a file, built only from a checked id (and, for a site prompt, a known host). */
export function knowledgePath(kind: KnowledgeFileKind, id: string, host?: string): string | null {
  if (!KNOWLEDGE_ID_PATTERN.test(id)) return null;
  if (kind === 'document') return `documents/${id}.md`;
  if (kind === 'persona') return `personas/${id}.md`;
  return host && (KNOWLEDGE_SITES as readonly string[]).includes(host)
    ? `personas/${id}/${host}.md`
    : null;
}

type FrontMatter = Record<string, string | string[]>;
export type ParsedFile =
  | { ok: true; front: FrontMatter; body: string }
  | { ok: false; error: string };

function parseValue(raw: string): string | string[] | null {
  const value = raw.trim();
  if (value.startsWith('[')) {
    try {
      const list = JSON.parse(value) as unknown;
      return Array.isArray(list) && list.every((item) => typeof item === 'string') ? list : null;
    } catch {
      // A plain list: items without quotes, split on commas.
      if (!value.endsWith(']')) return null;
      return value
        .slice(1, -1)
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    }
  }
  if (value.startsWith('"')) {
    try {
      const text = JSON.parse(value) as unknown;
      return typeof text === 'string' ? text : null;
    } catch {
      return null;
    }
  }
  return value;
}

/** Reads a knowledge file the way the registry does, or says why the registry would skip it. */
export function parseKnowledgeFile(text: string, { frontMatter = true } = {}): ParsedFile {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!frontMatter) return { ok: true, front: {}, body: normalized.trim() };
  if (!normalized.startsWith('---\n')) return { ok: false, error: 'No front matter at the top' };
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) return { ok: false, error: 'Front matter has no closing ---' };
  const front: FrontMatter = {};
  for (const line of normalized.slice(4, end).split('\n')) {
    if (!line.trim()) continue;
    const match = /^([a-z][a-zA-Z0-9_]*):(.*)$/.exec(line);
    if (!match) return { ok: false, error: `Not a key: value line: ${line.slice(0, 60)}` };
    const value = parseValue(match[2]!);
    if (value === null) return { ok: false, error: `Unreadable value for ${match[1]}` };
    front[match[1]!] = value;
  }
  return {
    ok: true,
    front,
    body: normalized
      .slice(end + 4)
      .replace(/^[^\n]*\n/, '')
      .trim(),
  };
}

const text = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;
const list = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : [];

export function readKnowledgeDocument(
  fileText: string
): { ok: true; document: KnowledgeDocument } | { ok: false; error: string } {
  const parsed = parseKnowledgeFile(fileText);
  if (!parsed.ok) return parsed;
  const title = text(parsed.front.title)?.trim();
  if (!title) return { ok: false, error: 'No title' };
  return {
    ok: true,
    document: {
      title,
      sites: list(parsed.front.sites),
      url: text(parsed.front.url),
      source: text(parsed.front.source),
      fetched: text(parsed.front.fetched),
      tags: list(parsed.front.tags),
      body: parsed.body,
    },
  };
}

export function readKnowledgePersona(
  fileText: string
): { ok: true; persona: KnowledgePersona } | { ok: false; error: string } {
  const parsed = parseKnowledgeFile(fileText);
  if (!parsed.ok) return parsed;
  const name = text(parsed.front.name)?.trim();
  if (!name) return { ok: false, error: 'No name' };
  return {
    ok: true,
    persona: {
      name,
      description: text(parsed.front.description),
      examples: list(parsed.front.examples),
      prompt: parsed.body,
    },
  };
}

function frontMatterLines(entries: [string, string | string[] | undefined][]): string {
  return entries
    .filter(([, value]) => (Array.isArray(value) ? value.length > 0 : !!value))
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join('\n');
}

/** What's wrong with a value before it is written, so the page never commits a file the registry skips. */
export function validateKnowledgeDocument(document: KnowledgeDocument): string | null {
  if (!document.title.trim()) return 'A title is required';
  if (/[\r\n]/.test(document.title)) return 'The title has to be one line';
  if (document.url && !/^https:\/\/\S+$/.test(document.url))
    return 'The link has to be an https URL';
  if (document.sites.some((site) => !/^[a-z0-9.-]+$/.test(site)))
    return 'A site is not a host name';
  if (document.tags.some((tag) => !tag.trim() || /[\r\n]/.test(tag))) return 'A tag is empty';
  if (!document.body.trim()) return 'The document needs a body';
  return null;
}

export function validateKnowledgePersona(persona: KnowledgePersona): string | null {
  if (!persona.name.trim()) return 'A name is required';
  if (/[\r\n]/.test(persona.name) || /[\r\n]/.test(persona.description ?? ''))
    return 'The name and description have to be one line';
  if (persona.examples.some((example) => !example.trim() || /[\r\n]/.test(example)))
    return 'An example question is empty';
  if (!persona.prompt.trim()) return 'The persona needs instructions';
  return null;
}

/** Browsers submit textarea line breaks as CRLF; files are written with LF, as the registry reads them. */
export const normalizeNewlines = (text: string) => text.replace(/\r\n?/g, '\n');

export function writeKnowledgeDocument(document: KnowledgeDocument): string {
  const front = frontMatterLines([
    ['title', document.title.trim()],
    ['sites', document.sites],
    ['url', document.url],
    ['source', document.source],
    ['fetched', document.fetched],
    ['tags', document.tags],
  ]);
  return `---\n${front}\n---\n\n${normalizeNewlines(document.body).trim()}\n`;
}

export function writeKnowledgePersona(persona: KnowledgePersona): string {
  const front = frontMatterLines([
    ['name', persona.name.trim()],
    ['description', persona.description?.trim()],
    ['examples', persona.examples],
  ]);
  return `---\n${front}\n---\n\n${normalizeNewlines(persona.prompt).trim()}\n`;
}

/** A new document's id: the title as a slug plus 8 hex digits, the repo's existing style. */
export function newKnowledgeId(title: string, suffix: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return `${slug || 'document'}-${suffix}`;
}

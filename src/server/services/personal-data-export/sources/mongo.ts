import { foldStepTypeCase } from '~/server/services/blocks/steps/orchestrator-denylist';
import {
  BLOCK_STEP_NAME,
  WORKFLOW_METADATA_BLOCK_STEPS_KEY,
  readBlockWorkflowSteps,
  resolveBlockWorkflowStep,
} from '~/server/services/blocks/block-workflow-steps';
import { isAppBlockTag } from '~/shared/utils/app-block-tags';
import { CREDENTIAL_NAME_RE, CLASSIFIER_NAME_RE } from '../column-policy';
import { jsonLinesFile, type ExportWriter, type ManifestFile } from '../output';

/**
 * Stored generation workflow documents, read from the database directly. This module never calls
 * the orchestrator: fetching a workflow through its API can activate it and refund Buzz (an import
 * guard test pins that).
 */

export const MONGO_DATABASE = 'prod';
export const MONGO_COLLECTION = 'workflows';
export const MONGO_BATCH_SIZE = 200;
export const MONGO_MAX_TIME_MS = 60_000;
/** Documents read at most; past it the manifest says the file is partial. */
export const MONGO_DOC_CAP = 50_000;

export const WORKFLOWS_FILE = 'data/mongo/generation-workflows.jsonl';

/**
 * A workflow `_id` is `<userId>-<timestamp>-<suffix>`, so a user's workflows are the `_id` range
 * from `"<userId>-"` up to `"<userId>."` (`.` sorts right after `-`). An index range on `_id`,
 * never a query by any other field, which would scan the collection.
 */
export function workflowRange(userId: number) {
  if (!Number.isSafeInteger(userId) || userId <= 0)
    throw new Error(`Refusing to export for user id ${String(userId)}`);
  return { _id: { $gte: `${userId}-`, $lt: `${userId}.` } };
}

export type WorkflowCursor = AsyncIterable<Record<string, unknown>> & { close(): Promise<void> };

/** The subset of a driver collection the export uses. */
export type WorkflowCollection = {
  find(
    filter: ReturnType<typeof workflowRange>,
    options: {
      sort: { _id: 1 };
      hint: '_id_';
      batchSize: number;
      maxTimeMS: number;
      limit: number;
    }
  ): WorkflowCursor;
};

const BLOCKED_KEYS = ['blockedReason', 'blocked', 'BlockedReason', 'Blocked'] as const;

function isBlockedOutput(o: Record<string, unknown>) {
  return BLOCKED_KEYS.some((k) => o[k] !== undefined && o[k] !== null && o[k] !== false);
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

/**
 * Keys dropped inside a subtree the allowlist keeps whole (the user's own request settings), as a
 * second guard behind the allowlist. Case-insensitive, because stored documents use PascalCase.
 */
const NESTED_DENY_RE =
  /(callback|scan|hash|blobkey|trace|moderat|safety|classif|score|label|verdict|audit|xguard|clavata|matchedterm|matchedregex|threshold|policy|rating|flagged|^category$|reason|blocked|^user$|^messages$|responseformat|chattemplate)/i;

/**
 * Step types the generator submits for a user: every type `normalizeStepOutput`
 * (orchestration-new.service.ts) shows the user, which a test checks, plus training, plus the
 * language-model, captioning and App Block types. A type with a `STEP_SHAPES` entry carries the
 * site's or an App author's own text in its input, so it is written through that entry, never the
 * generation step's whole-input shape.
 */
export const USER_STEP_TYPES: ReadonlySet<string> = new Set(
  [
    'chatCompletion',
    'promptEnhancement',
    'mediaCaptioning',
    'audioCaptioning',
    'customComfy',
    'textToImage',
    'imageGen',
    'comfy',
    'model3DPreview',
    'imageUpscaler',
    'preprocessImage',
    'imageBackgroundRemoval',
    'videoGen',
    'videoUpscaler',
    'videoEnhancement',
    'videoInterpolation',
    'preprocessVideo',
    'aceStepAudio',
    'miniMaxMusic3',
    'yuE2',
    'soniloAudioGen',
    'seedAudioGen',
    'polyGen',
    'training',
    'imageResourceTraining',
  ].map(foldStepTypeCase)
);

/**
 * A site-set purpose such as `text-scan-preview` or `imageReview`: split into words at separators
 * and case changes, and matched word by word with its inflections, so `checkpoint` is not one.
 */
const SYSTEM_PURPOSE_WORD_RE =
  /^(scan|scann|moderat\w*|audit|review|classif\w*|check)(s|es|ed|ing)?$/;
const isSystemPurpose = (purpose: string) =>
  purpose
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .some((w) => SYSTEM_PURPOSE_WORD_RE.test(w));

/** The step type as the block denylist compares it, with any `Step` class-name suffix removed. */
const stepType = (t: unknown) =>
  typeof t === 'string' ? foldStepTypeCase(t).replace(/step$/, '') : undefined;

/**
 * Only generations the user asked for are written: a workflow is kept when EVERY step's type is in
 * `USER_STEP_TYPES` and nothing marks it as the site's own. Anything else (an automated check, a
 * step type added later, a step with no type) is left out whole, so a new internal workflow stays
 * out of the archive until its step type is listed. Stored step types appear both as the client
 * name (`imageGen`) and as the class name (`ImageGenStep`), so they are compared lower-cased with
 * any `Step` suffix removed.
 */
export function isUserGeneration(doc: unknown): boolean {
  if (!isObject(doc)) return false;
  const meta = isObject(doc.Metadata) ? doc.Metadata : {};
  if (typeof meta.purpose === 'string' && isSystemPurpose(meta.purpose)) return false;
  if ('scan' in meta) return false;
  const steps = Array.isArray(doc.Steps) ? doc.Steps : [];
  if (steps.length === 0) return false;
  return steps.every((s) => {
    if (!isObject(s)) return false;
    const t = stepType(s._t);
    return !!t && USER_STEP_TYPES.has(t) && !/scan/i.test(String(s.Name ?? ''));
  });
}

/**
 * Which keys of a stored workflow document are written. `leaf`: a plain value (or a list of them),
 * never an object. `text`: a string, or the `Text` of each part in a list of message parts. `tree`:
 * the user's own settings, kept whole except for credential-, classifier- and `NESTED_DENY_RE` keys.
 * `graph`: a ComfyUI graph the user built (see `keepGraph`): entries whose key is credential-named
 * or shaped like a link or key are dropped, and links, file ids and credential-shaped text in its
 * values are replaced. The settings deny list is not applied, since node inputs are free-form.
 * `airs`: a list of resource AIRs, as `leaf`, except that a stored file's id is replaced, as it is
 * in a graph. Model AIRs are kept.
 * An object: only the keys it names. A function: the shape for that object, chosen from its value.
 * Every other key is left out, so a field the orchestrator adds later stays out of the archive
 * until it is listed here.
 */
type Shape =
  | 'leaf'
  | 'text'
  | 'tree'
  | 'graph'
  | 'airs'
  | ((value: Record<string, unknown>) => Shape)
  | { readonly [key: string]: Shape };

/** A map keyed by the user's own names (one entry per file), each entry reduced by `shape`. */
const eachValue =
  (shape: Shape): Shape =>
  (value) =>
    Object.fromEntries(Object.keys(value).map((k) => [k, shape]));

const PAYMENT_TIPS: Shape = { Civitai: 'leaf', Creators: 'leaf' };

/** An output file: its link and what it is, never its job id or storage fields. */
const MEDIA: Shape = {
  _id: 'leaf',
  Url: 'leaf',
  UrlExpiresAt: 'leaf',
  PreviewUrl: 'leaf',
  PreviewUrlExpiresAt: 'leaf',
  Available: 'leaf',
  Width: 'leaf',
  Height: 'leaf',
  Duration: 'leaf',
  Format: 'leaf',
  NSFWLevel: 'leaf',
};

const ANIMATIONS: Shape = Object.fromEntries(
  ['Walking', 'Running'].flatMap((m) =>
    ['Model', 'FbxModel', 'ArmatureModel'].map((f) => [`${m}${f}`, MEDIA])
  )
);

const STEP_BASE = {
  _t: 'leaf',
  Name: 'leaf',
  Status: 'leaf',
  Priority: 'leaf',
  StartedAt: 'leaf',
  CompletedAt: 'leaf',
  Cost: { Base: 'leaf', Factors: 'tree', Fixed: 'tree', Fees: 'tree', Tips: PAYMENT_TIPS },
  Jobs: { Status: 'leaf', StartedAt: 'leaf', CompletedAt: 'leaf', Cost: 'leaf' },
} as const satisfies Shape;

const CHAT_STEP: Shape = { ...STEP_BASE, Output: { Choices: { Message: { Content: 'text' } } } };

/**
 * Steps whose input holds text the user did not write, by `stepType`. Each lists only the user's
 * own values and the results: never a chat message (system, user-role templates and App Block
 * prompts all sit in the messages; the user's own prompt is in the workflow's `Metadata.params`),
 * a site-built instruction, the prompt checker's issues, or an App Block author's graph.
 */
const STEP_SHAPES: ReadonlyMap<string, Shape> = new Map<string, Shape>([
  ['chatcompletion', CHAT_STEP],
  [
    'promptenhancement',
    {
      ...STEP_BASE,
      Input: { Ecosystem: 'leaf', Prompt: 'leaf', NegativePrompt: 'leaf' },
      Output: { EnhancedPrompt: 'leaf', EnhancedNegativePrompt: 'leaf', Recommendations: 'leaf' },
    },
  ],
  ['mediacaptioning', { ...STEP_BASE, Input: { MediaUrl: 'leaf' }, Output: { Caption: 'leaf' } }],
  [
    'audiocaptioning',
    {
      ...STEP_BASE,
      Input: { MediaUrl: 'leaf' },
      Output: { Results: eachValue({ Caption: 'leaf' }) },
    },
  ],
  // In an App Block run the form values a user typed are baked into the author's graph and cannot be
  // told apart from the author's own text there, so only the run's files and the models it used are
  // written.
  ['customcomfy', { ...STEP_BASE, Input: { Resources: 'airs' }, Output: { Blobs: MEDIA } }],
]);

/**
 * A custom workflow step the user submitted themselves (Comfy Cloud, or their own ComfyUI through
 * the node pack): the graph is theirs, so it is written, masked by `keepGraph`. Every other input
 * field belongs to the submitting host and stays out.
 */
const USER_COMFY_STEP: Shape = {
  ...STEP_BASE,
  Input: { Resources: 'airs', Workflow: 'graph' },
  Output: { Blobs: MEDIA },
};

// Every output key the generator shows the user (`normalizeStepOutput`), plus training epochs.
const GENERATION_OUTPUT: Shape = {
  Images: MEDIA,
  Image: MEDIA,
  Video: MEDIA,
  AdditionalVideos: MEDIA,
  Blob: MEDIA,
  Blobs: MEDIA,
  Model: MEDIA,
  FbxModel: MEDIA,
  Thumbnail: MEDIA,
  RiggedModel: MEDIA,
  RiggedFbxModel: MEDIA,
  AnimatedModel: MEDIA,
  AnimatedFbxModel: MEDIA,
  BasicAnimations: ANIMATIONS,
  Epochs: { EpochNumber: 'leaf', Model: MEDIA, Samples: MEDIA },
};

const GENERATION_STEP: Shape = { ...STEP_BASE, Input: 'tree', Output: GENERATION_OUTPUT };

/**
 * A generation step chained to a chat, captioning, enhancement or App Block step: the site or the
 * App author built its input (an album-cover prompt wrapped around the user's text, an App's own
 * prompt), so only its outputs are written. The user's own prompt is in `Metadata.params`.
 */
const CHAINED_GENERATION_STEP: Shape = { ...STEP_BASE, Output: GENERATION_OUTPUT };

/** A step the site ran without showing its result. */
function isSuppressed(step: Record<string, unknown>): boolean {
  return [step.Metadata, step.metadata].some((m) => isObject(m) && m.suppressOutput === true);
}

const stepShape = (step: Record<string, unknown>) => STEP_SHAPES.get(stepType(step._t) ?? '');
// A result the user was never shown is the model's answer to the site's or the author's prompt.
const ownShape = (step: Record<string, unknown>) => {
  const shape = stepShape(step);
  return shape && isSuppressed(step) ? STEP_BASE : shape;
};
const userShape = (step: Record<string, unknown>) => {
  const shape = ownShape(step);
  return shape && shape !== STEP_BASE && stepType(step._t) === 'customcomfy'
    ? USER_COMFY_STEP
    : shape;
};
const STEP: Shape = (step) => userShape(step) ?? GENERATION_STEP;
const CHAINED_STEP: Shape = (step) => userShape(step) ?? CHAINED_GENERATION_STEP;

/**
 * An App Blocks submit stamps `app-block:<appId>` on the server (`buildWorkflowTags`); callers cannot
 * set it. A run that loses the tag and records no block steps reads as the user's own, so this
 * depends on `buildWorkflowTags` keeping it.
 */
function hasAppBlockTag(doc: Record<string, unknown>): boolean {
  return [doc.Tags, doc.tags].some(
    (tags) => Array.isArray(tags) && tags.some((t) => typeof t === 'string' && isAppBlockTag(t))
  );
}

/**
 * Whether a step of an App Block run was hidden, or `null` for any other run. A multi-step App
 * Block submit writes `Metadata.blockWorkflowSteps`, and a step's `suppressOutput` lives only
 * there, never on the step; it is read with the site's own readers, so a `repeat` child
 * (`<name>.<n>`) is hidden with its parent. A record those readers reject (malformed or empty)
 * counts every step as hidden, since the export cannot tell which were. A `kind:'step'` submit
 * records nothing and names its one step `BLOCK_STEP_NAME`; a one-step `kind:'workflow'` run
 * still writes the record. A run with neither, but with the server-stamped App Block tag, is still
 * an App's, with no step hidden.
 */
function appBlockHidden(doc: Record<string, unknown>): ((name: unknown) => boolean) | null {
  const metadata = [doc.Metadata, doc.metadata].find(
    (m) => isObject(m) && m[WORKFLOW_METADATA_BLOCK_STEPS_KEY] !== undefined
  );
  if (!metadata) {
    const steps = Array.isArray(doc.Steps) ? doc.Steps : [];
    const marked = steps.some((s) => isObject(s) && s.Name === BLOCK_STEP_NAME);
    return marked || hasAppBlockTag(doc) ? () => false : null;
  }
  const recorded = readBlockWorkflowSteps(metadata);
  if (!recorded) return () => true;
  return (name) => resolveBlockWorkflowStep(recorded, name)?.suppressOutput === true;
}

/**
 * A step of an App Block run. No chat reply is written: each answers the App author's prompt, and
 * the site moderates its text only when it shows it, so the reply on the document is unchecked. A
 * hidden language-model, captioning or custom workflow step writes no result; a hidden generation
 * step still lists its files, which are the user's own. The App author's graph builds every step's
 * input, so none is written, except the models a custom workflow ran; the user's own values are in
 * `Metadata.params`.
 */
const appBlockStep =
  (hidden: (name: unknown) => boolean): Shape =>
  (step) => {
    const type = stepType(step._t);
    if (type === 'chatcompletion') return STEP_BASE;
    const own = ownShape(step);
    if (!own) return CHAINED_GENERATION_STEP;
    if (own === STEP_BASE || hidden(step.Name)) return STEP_BASE;
    if (type === 'customcomfy') return own;
    const { Input: _authorInput, ...outputsOnly } = own as Record<string, unknown>;
    return outputsOnly as Shape;
  };

const WORKFLOW_FIELDS = {
  _id: 'leaf',
  Status: 'leaf',
  CreatedAt: 'leaf',
  StartedAt: 'leaf',
  CompletedAt: 'leaf',
  DeletedAt: 'leaf',
  // No Tags: callers set them freely and they can name internal pipelines.
  NSFWLevel: 'leaf',
  AllowMatureContent: 'leaf',
  Currencies: 'leaf',
  Tips: PAYMENT_TIPS,
  Transactions: { List: { AccountType: 'leaf', Amount: 'leaf', Type: 'leaf' } },
  Metadata: {
    params: 'tree',
    resources: 'tree',
    name: 'leaf',
    imageCount: 'leaf',
    modelId: 'leaf',
    modelVersionId: 'leaf',
    loraType: 'leaf',
    media: 'leaf',
    cardType: 'leaf',
    trigger: 'leaf',
    isPrivateGeneration: 'leaf',
    // A prompt enhancement's own instruction; the step's `Instruction` is the site's wrapping of it.
    userInstruction: 'leaf',
  },
} as const satisfies Shape;

export const WORKFLOW_SHAPE: Shape = (doc) => {
  const hidden = appBlockHidden(doc);
  if (hidden) return { ...WORKFLOW_FIELDS, Steps: appBlockStep(hidden) };
  const steps = Array.isArray(doc.Steps) ? doc.Steps : [];
  const chained = steps.some((s) => isObject(s) && stepShape(s));
  return { ...WORKFLOW_FIELDS, Steps: chained ? CHAINED_STEP : STEP };
};

function plain(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  return value;
}

function keepTree(value: unknown): unknown {
  if (Array.isArray(value))
    return value.filter((v) => !(isObject(v) && isBlockedOutput(v))).map(keepTree);
  if (!isObject(value)) return plain(value);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (CREDENTIAL_NAME_RE.test(k) || CLASSIFIER_NAME_RE.test(k) || NESTED_DENY_RE.test(k))
      continue;
    if (isObject(v) && isBlockedOutput(v)) continue;
    if (COMFY_GRAPH_KEY_RE.test(k)) {
      const graph = reduceGraph(v, (g) => keepGraph(keepTree(g)));
      if (graph !== undefined) out[k] = graph;
      continue;
    }
    out[k] = keepTree(v);
  }
  return out;
}

export const GRAPH_MEDIA_REMOVED = '[media reference removed]';
export const GRAPH_CREDENTIAL_REMOVED = '[credential removed]';

const COMFY_GRAPH_KEY_RE = /^comfyworkflow$/i;
const STORED_FILE_RE = /orchestrator:blob/i;

/**
 * The longest graph value or key that is checked. A longer value is written as the media
 * placeholder whole, and an entry with a longer key is left out: an inline file is the likely
 * reason, and the patterns stay cheap.
 */
export const GRAPH_VALUE_MAX = 16 * 1024;

/**
 * Anything in a graph value that points at media, wherever it sits in the string. It could be a file
 * our checks withheld, so it is never written, whatever node holds it: any scheme (`https://`, also
 * with whitespace around `:` or inside `://`, and with `\` for `/`), a protocol-relative `//host`,
 * `www.`, an inline file (`data:`, also as `data :`) or a blob, a stored file's id, a bare
 * `host.tld/path` (also with a full-width or ideographic dot, which a browser reads as `.` in a
 * host), or a long run of base64 or base64url (an inline image with no prefix). A pattern
 * that reaches back over the rest of a word starts only where the word does (`(?<!\S)`), so each
 * value is scanned in linear time.
 */
const GRAPH_MEDIA_SOURCE =
  /((?<!\S)\S*?\s*:\s*[\/\\]\s*[\/\\]\s*\S*|(?<!\S)[\/\\]{2}\S+|\bwww[.\u3002\uff0e\uff61]\S+|\bdata\s*:\s*\S+|\bblob:\S+|(?<!\S)\S*?orchestrator:blob\S*|(?<!\S)\S*?[a-z0-9-][.\u3002\uff0e\uff61][a-z0-9-]+[\/\\]\S*|(?<![a-z0-9+/_-])[a-z0-9+/_-]{200,}={0,2})/
    .source;
/**
 * Anything in a graph value shaped like a credential, whatever key holds it: an auth scheme with a
 * token after it, a JWT, a prefixed API key with a digit in it (OpenAI, Hugging Face, GitHub, AWS,
 * Slack, Google, Replicate), or 32 hex characters (the shape of a Civitai API key). Short plain
 * words after "basic" or "bearer" ("basic shading") are not a token. The digit lookahead is bounded so a
 * long run of prefixes stays linear.
 */
const GRAPH_CREDENTIAL_SOURCE =
  /(\b(bearer|basic)\s+[\w+/=.~-]{16,}|\beyJ[\w-]+\.[\w-]+(\.[\w-]+)?|\b(sk|pk|rk|hf|gh[pousr]|github_pat|xox[abpr]|r8)[-_](?=[\w-]{0,64}\d)[\w-]{16,}|\b(AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[\w-]{30,}|\b[0-9a-f]{32}\b)/
    .source;
const GRAPH_MEDIA_RE = new RegExp(GRAPH_MEDIA_SOURCE, 'gi');
const GRAPH_CREDENTIAL_RE = new RegExp(GRAPH_CREDENTIAL_SOURCE, 'gi');
const GRAPH_MEDIA_TEST_RE = new RegExp(GRAPH_MEDIA_SOURCE, 'i');
const GRAPH_CREDENTIAL_TEST_RE = new RegExp(GRAPH_CREDENTIAL_SOURCE, 'i');
const WRAPPED_BASE64_RE = /[a-z0-9+/_-]{200,}/i;
/** Line breaks only: taking out every space too would mask ordinary prose. */
const LINE_BREAK_RE = /[\r\n\u0085\u2028\u2029]+/g;

/** Base64 wrapped across lines (MIME wraps every 76 characters): tested with the breaks taken out. */
function isWrappedBase64(s: string): boolean {
  return WRAPPED_BASE64_RE.test(s.replace(LINE_BREAK_RE, ''));
}
/** Key names that hold a credential beyond `CREDENTIAL_NAME_RE`: request headers and cloud keys. */
const GRAPH_CREDENTIAL_KEY_RE = /(authorization|x[-_]?api[-_]?key|access[-_]?key)/i;
/**
 * Invisible, direction-control and filler characters that could split a link so the patterns miss
 * it: soft hyphen, grapheme joiner, Arabic letter mark, Hangul fillers, Mongolian vowel separator,
 * zero-width and bidi controls, word joiner and invisible operators, variation selectors, the byte
 * order mark and the tag block.
 */
const INVISIBLE_RE =
  /[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  colon: ':',
  sol: '/',
  bsol: '\\',
  period: '.',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
};

/** Thrown when an encoded value cannot be decoded with confidence; the value is then masked. */
class Undecodable extends Error {}

/**
 * One round of percent, HTML-entity and JavaScript `\u` escape decoding. A percent run that does not
 * decode, or a `%u` escape, throws `Undecodable`: such a value cannot be checked, so it is not
 * written.
 */
function decodeOnce(s: string): string {
  const escaped = s.replace(
    /\\u\{([0-9a-f]{1,6})\}|\\u([0-9a-f]{4})/gi,
    (m, braced: string | undefined, four: string | undefined) => {
      const code = parseInt(braced ?? four ?? '', 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
  );
  if (/%u[0-9a-f]{4}/i.test(escaped)) throw new Undecodable();
  const percent = escaped.replace(/(%[0-9a-f]{2})+/gi, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      throw new Undecodable();
    }
  });
  return percent.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, body: string) => {
    const hex = /^#x/i.test(body);
    const code = body[0] === '#' ? parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10) : undefined;
    if (code !== undefined) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    return NAMED_ENTITIES[body.toLowerCase()] ?? m;
  });
}

const DECODE_LAYERS = 3;

/**
 * The placeholder for a string whose decoded form (percent, HTML-entity or `\u` encoded, up to three
 * layers) still holds a link, wrapped base64 or a credential after masking, or `undefined` when it
 * holds none. A value that does not decode, or is still encoded after three layers, gets the media
 * placeholder.
 */
function encodedMarker(s: string): string | undefined {
  let decoded = s;
  try {
    for (let i = 0; i <= DECODE_LAYERS; i++) {
      const next = decodeOnce(decoded).replace(INVISIBLE_RE, '');
      if (next === decoded) return undefined;
      if (i === DECODE_LAYERS) return GRAPH_MEDIA_REMOVED;
      decoded = next;
      if (GRAPH_MEDIA_TEST_RE.test(decoded) || isWrappedBase64(decoded)) return GRAPH_MEDIA_REMOVED;
      if (GRAPH_CREDENTIAL_TEST_RE.test(decoded)) return GRAPH_CREDENTIAL_REMOVED;
    }
  } catch (e) {
    if (e instanceof Undecodable) return GRAPH_MEDIA_REMOVED;
    throw e;
  }
  return undefined;
}

/** Whether a graph key is credential-named or holds a link or a key, plain or encoded. */
function isMaskedKey(k: string): boolean {
  if (k.length > GRAPH_VALUE_MAX) return true;
  const key = k.replace(INVISIBLE_RE, '');
  return (
    CREDENTIAL_NAME_RE.test(key) ||
    GRAPH_CREDENTIAL_KEY_RE.test(key) ||
    GRAPH_MEDIA_TEST_RE.test(key) ||
    GRAPH_CREDENTIAL_TEST_RE.test(key) ||
    isWrappedBase64(key) ||
    encodedMarker(key) !== undefined
  );
}

/** A stored file's id, the same reference the graph masker replaces, written as the placeholder. */
function maskStoredFile(value: unknown): unknown {
  return typeof value === 'string' && STORED_FILE_RE.test(value.replace(INVISIBLE_RE, ''))
    ? GRAPH_MEDIA_REMOVED
    : value;
}

function keepGraphValue(value: unknown): unknown {
  if (typeof value !== 'string') return plain(value);
  if (value.length > GRAPH_VALUE_MAX) return GRAPH_MEDIA_REMOVED;
  const visible = value.replace(INVISIBLE_RE, '');
  const masked = visible
    .replace(GRAPH_MEDIA_RE, GRAPH_MEDIA_REMOVED)
    .replace(GRAPH_CREDENTIAL_RE, GRAPH_CREDENTIAL_REMOVED);
  // Base64 wrapped across lines, or an encoded link or key, cannot be masked in place, so the
  // whole value is replaced.
  if (isWrappedBase64(masked)) return GRAPH_MEDIA_REMOVED;
  const marker = encodedMarker(masked);
  if (marker) return marker;
  // Nothing matched: the text is written as the user wrote it, emoji selectors and joiners included.
  return masked === visible ? value : masked;
}

function keepGraph(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(keepGraph);
  if (!isObject(value)) return keepGraphValue(value);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    // A key can carry a link or a key as well as a value can; such an entry is left out whole.
    if (isMaskedKey(k)) continue;
    out[k] = keepGraph(v);
  }
  return out;
}

/**
 * The orchestrator stores a submitted graph as a JSON string, so it is parsed, reduced and written
 * back as a string, as held. A string that is not a JSON object is left out: it cannot be checked.
 */
function reduceGraph(value: unknown, reduce: (graph: unknown) => unknown = keepGraph): unknown {
  if (isObject(value)) return reduce(value);
  if (typeof value !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  return isObject(parsed) ? JSON.stringify(reduce(parsed)) : undefined;
}

function reduceBy(value: unknown, shape: Shape): unknown {
  if (shape === 'tree') return keepTree(value);
  if (shape === 'graph') return reduceGraph(value);
  if (shape === 'airs') {
    const airs = reduceBy(value, 'leaf');
    return Array.isArray(airs) ? airs.map(maskStoredFile) : maskStoredFile(airs);
  }
  if (shape === 'leaf') {
    if (Array.isArray(value)) return value.filter((v) => !isObject(v)).map(plain);
    return isObject(value) ? undefined : plain(value);
  }
  if (shape === 'text') {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) return undefined;
    return value.flatMap((p) => (isObject(p) && typeof p.Text === 'string' ? [p.Text] : []));
  }
  if (Array.isArray(value))
    return value.filter((v) => isObject(v) && !isBlockedOutput(v)).map((v) => reduceBy(v, shape));
  if (!isObject(value)) return undefined;
  if (isBlockedOutput(value)) return undefined;
  if (typeof shape === 'function') return reduceBy(value, shape(value));
  const out: Record<string, unknown> = {};
  for (const [k, child] of Object.entries(shape)) {
    if (!(k in value)) continue;
    const v = reduceBy(value[k], child);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * A workflow document as written: only the keys `WORKFLOW_SHAPE` lists, so system fields
 * (automated-check results, storage keys, trace ids, internal state) are left out, and any output
 * marked blocked is left out entirely, URL and all.
 */
export function reduceWorkflow(value: unknown): unknown {
  return reduceBy(value, WORKFLOW_SHAPE) ?? {};
}

export async function exportWorkflows({
  userId,
  writer,
  collection,
}: {
  userId: number;
  writer: ExportWriter;
  collection: WorkflowCollection;
}): Promise<ManifestFile> {
  const entry: ManifestFile = {
    file: WORKFLOWS_FILE,
    source: 'mongo',
    rows: 0,
    description:
      "Your generation workflows: prompts, settings, resources, steps and dates. Outputs are listed as links and details, not files. Chat (language-model) steps list the replies you received; your own prompt is in the workflow's settings. For some runs we've left out the inputs because they can't be separated from text written by Civitai or by an App's author. This covers messages sent to a language model, and steps that build on a language-model, captioning or App Block step. Your own prompt is still included where we hold it separately. ComfyUI workflows you submitted yourself include your graph. Links and file references inside it appear as \"[media reference removed]\", and values that look like passwords or keys appear as \"[credential removed]\". The files each run produced are listed as its outputs. Most App Block runs list their outputs and the resources they used, but not the values you entered into the App's form, because those can't be separated from the App author's workflow, and not the replies of language-model steps inside the App. Not included: workflows the site runs itself, and generations that include image format conversion steps.",
    status: 'complete',
  };
  // One past the cap, so reaching it is distinguishable from having exactly that many.
  const cursor = collection.find(workflowRange(userId), {
    sort: { _id: 1 },
    hint: '_id_',
    batchSize: MONGO_BATCH_SIZE,
    maxTimeMS: MONGO_MAX_TIME_MS,
    limit: MONGO_DOC_CAP + 1,
  });
  const docs = async function* () {
    let n = 0;
    try {
      for await (const doc of cursor) {
        if (++n > MONGO_DOC_CAP) {
          entry.status = 'partial';
          break;
        }
        if (!isUserGeneration(doc)) continue;
        yield reduceWorkflow(doc);
      }
    } catch (e) {
      // The time limit: what was read stays, and the file says it is partial.
      if ((e as { codeName?: string })?.codeName !== 'MaxTimeMSExpired') throw e;
      entry.status = 'partial';
    } finally {
      await cursor.close();
    }
  };
  await writer.addFile(
    WORKFLOWS_FILE,
    jsonLinesFile(docs(), () => entry.rows++)
  );
  return entry;
}

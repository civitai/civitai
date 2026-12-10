import { redactSecrets } from '~/server/utils/redact-secret-shapes';

/**
 * Sanitizer for the App Blocks build-failure excerpt.
 *
 * WHY THIS EXISTS
 * ---------------
 * When an app's Tekton build fails, the only actionable information ("no
 * package-lock.json is committed", "tsc: Cannot find module ...") lives in a
 * build log the third-party author has no access to. The build callback now
 * carries an OPTIONAL `failureReason` excerpt so we can show the author WHY their
 * build failed instead of a bare "Build Failed".
 *
 * THAT EXCERPT IS TENANT-INFLUENCED CONTENT. It is a slice of the build log of
 * code the app author wrote -- an author who controls its bytes can put anything
 * in it (ANSI escapes, terminal control sequences, NUL, `</script>`, a 4 KB
 * blob). It arrives over an HMAC-authenticated channel, but authentication only
 * proves WHO sent it, never that the CONTENT is safe. So we re-sanitize
 * server-side, unconditionally, before it is ever persisted to
 * `app_block_publish_requests.deploy_detail`.
 *
 * The rendering path (React text nodes, never `dangerouslySetInnerHTML`) already
 * escapes, and the sibling `/api/v1/blocks/submissions` JSON path escapes on
 * serialization -- this is defence-in-depth so the STORED value is guaranteed
 * printable text + newlines regardless of who consumes it later (a log line, a
 * terminal `psql` session, a future non-React surface).
 *
 * IMPLEMENTATION NOTE: every escape/control character below is built from an
 * explicit `String.fromCharCode` constant rather than a `\xNN` literal, so this
 * source file contains no raw control bytes and the intent of each pattern stays
 * readable in a diff.
 */

/**
 * Hard ceiling on the sanitized excerpt. The pipeline contract caps
 * `failureReason` at 2000 chars; this is the independent server-side enforcement
 * (never trust the sender's cap).
 *
 * Budget for the STORED `deploy_detail`, which is `"Build <status>" + "\n\n" +
 * <excerpt>`: the status prefix is itself sliced to 60 chars, so the worst case is
 * 6 + 60 + 2 + 3000 = 3068 chars -- comfortably under the 4000-char total cap this
 * feature commits to. (`deploy_detail` is unbounded TEXT in Postgres, so the cap
 * is a product / DoS decision, not a schema limit.)
 */
export const MAX_BUILD_FAILURE_REASON_CHARS = 3000;

/** Appended when the excerpt is cut, so a reader knows they are not seeing it all. */
export const BUILD_FAILURE_TRUNCATION_MARKER = '\n... [truncated]';

/**
 * Defensive input ceiling applied BEFORE any regex work. The transport already
 * bounds this (MAX_BODY_BYTES = 8 KiB on the callback), but slicing first means
 * the sanitizer's cost is bounded by a constant no matter how it is called -- no
 * pathological-input CPU spike on the request path.
 */
const MAX_RAW_INPUT_CHARS = 8000;

const ESC = String.fromCharCode(0x1b); // ESC
const BEL = String.fromCharCode(0x07); // BEL (OSC terminator)
const CSI8 = String.fromCharCode(0x9b); // 8-bit CSI introducer

/**
 * Terminal escape sequences, stripped BEFORE the generic control-character pass.
 * Order matters: removing the bare ESC first would leave the human-visible
 * garbage tail (`[0m`, `]0;title`) behind as ordinary text.
 *
 * Every pattern is linear-time -- no nested quantifiers and no alternation inside
 * a repetition -- so this is not a ReDoS surface. (The OSC body class excludes
 * both terminators AND ESC, which is what removes the backtracking ambiguity.)
 */
const ESCAPE_SEQUENCE_PATTERNS: RegExp[] = [
  // OSC: ESC ] ... terminated by BEL or ST (ESC \), or unterminated at end of input.
  new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?`, 'g'),
  // CSI: ESC [ params intermediates final -- SGR colours, cursor moves, erases.
  new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, 'g'),
  // 8-bit CSI (0x9B): same grammar, single-byte introducer.
  new RegExp(`${CSI8}[0-?]*[ -/]*[@-~]`, 'g'),
  // Any OTHER escape sequence, per the ECMA-48 grammar: ESC, zero or more
  // intermediate bytes (0x20-0x2F), one final byte (0x30-0x7E). Covers charset
  // selects (ESC ( B), ESC =, ESC >, ESC 7/8, and the two-character Fe escapes.
  // Runs AFTER the CSI/OSC patterns above, so it only sees what they left.
  // The two character classes are disjoint, so this is unambiguous + linear.
  new RegExp(`${ESC}[ -/]*[0-~]`, 'g'),
  // A lone/trailing ESC with nothing usable after it.
  new RegExp(ESC, 'g'),
];

/**
 * Is this code point allowed in the sanitized output?
 *
 * Allowed: `\n` (0x0A) and every printable character from 0x20 up, EXCEPT DEL
 * (0x7F) and the C1 control block (0x80-0x9F). `\t` and `\r` are rewritten before
 * this predicate runs, so they are correctly rejected here as leftovers.
 */
function isAllowedChar(code: number): boolean {
  if (code === 0x0a) return true; // newline -- the one control character we keep
  if (code < 0x20) return false; // C0 controls (NUL, BEL, VT, FF, ESC, ...)
  if (code === 0x7f) return false; // DEL
  if (code >= 0x80 && code <= 0x9f) return false; // C1 controls
  return true;
}

/** Drop every disallowed control character in one linear pass. */
function stripControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (isAllowedChar(text.charCodeAt(i))) out += text[i];
  }
  return out;
}

/**
 * Normalize an untrusted build-failure excerpt into printable text + `\n` only.
 *
 * Pure and total -- never throws, never touches I/O, and returns `undefined` for
 * anything that is not a non-empty string after sanitization, so callers can use
 * a plain truthiness check to decide whether there is an excerpt to show.
 *
 * Guarantees on the returned value:
 *   1. contains no ANSI/CSI/OSC escape sequence;
 *   2. contains no control character other than `\n` -- no `\r`, no `\t`, no NUL,
 *      no DEL, no C1;
 *   3. has no run of more than one blank line, and no trailing spaces per line;
 *   4. is at most {@link MAX_BUILD_FAILURE_REASON_CHARS} characters, ending in
 *      {@link BUILD_FAILURE_TRUNCATION_MARKER} when it was cut;
 *   5. is trimmed (no leading/trailing whitespace).
 *
 * NOT done, deliberately: HTML escaping. `<`, `>`, `&`, `"` are legitimate
 * build-log characters (`Cannot find module "foo"`, `a < b`) and are preserved
 * verbatim -- escaping belongs to the renderer, and every current consumer (React
 * text nodes, JSON) escapes correctly. A raw `</script>` in the excerpt is
 * therefore preserved AS TEXT, and is safe precisely because it is never
 * interpolated into an HTML or script context.
 */
export function sanitizeBuildFailureReason(raw: unknown): string | undefined {
  const text = sanitizeUncapped(raw);
  // 5. Hard truncate. The marker REPLACES the tail so the total never exceeds the
  //    cap (a marker appended past the cap would defeat the point).
  return text === undefined ? undefined : capExcerpt(text);
}

/**
 * Steps 1-4 of {@link sanitizeBuildFailureReason}, without the length cap: the input is still
 * bounded ({@link MAX_RAW_INPUT_CHARS}), so the redaction pass can run over the whole text and
 * cut once at the end.
 */
function sanitizeUncapped(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw.length === 0) return undefined;

  // Bound the work before any regex touches it.
  let text = raw.length > MAX_RAW_INPUT_CHARS ? raw.slice(0, MAX_RAW_INPUT_CHARS) : raw;

  // 1. Terminal escape sequences (must precede the control-character sweep).
  for (const pattern of ESCAPE_SEQUENCE_PATTERNS) text = text.replace(pattern, '');

  // 2. Line endings: CRLF -> LF, then drop any stray CR (a bare CR would otherwise
  //    overwrite the line in a terminal / render as an invisible artifact).
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '');

  // 3. Tabs -> a single space (preserves word separation without terminal-width
  //    surprises); then remove every remaining disallowed control character.
  text = stripControlChars(text.replace(/\t/g, ' '));

  // 4. Trim trailing whitespace per line, then collapse blank-line runs to one.
  text = text
    .split('\n')
    .map((line) => line.replace(/ +$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text.length === 0 ? undefined : text;
}

/** What an internal host name or address is replaced with in a stored excerpt. */
export const INTERNAL_HOST_PLACEHOLDER = '[internal-host]';

/**
 * Host names and addresses that only mean something inside the platform's network: cluster
 * service names, `.internal` / `.local` names, and private IPv4 addresses (RFC 1918 and the
 * shared CGNAT range). Linear patterns only.
 */
const INTERNAL_HOST_PATTERNS: RegExp[] = [
  /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.svc(?:\.cluster\.local)?\b/gi,
  /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:internal|local|lan)\b/gi,
  /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g,
  /\b192\.168\.\d{1,3}\.\d{1,3}\b/g,
  /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/g,
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Placeholders for the build sandbox's own details (see {@link redactSandboxDetails}). */
const CGROUP_PLACEHOLDER = '<cgroup>';
const POD_UID_PLACEHOLDER = '<uid>';
const BUILD_HOST_PLACEHOLDER = '<build-host>';
const PLATFORM_ENV_PLACEHOLDER = '<platform-env>';

/*
 * Cost: every rule is linear in the excerpt length however the input is shaped. A rule that
 * would otherwise backtrack is applied per WORD (one greedy character-class run), and the per-word
 * test tries a bounded alternation at each position.
 *
 * Precision matters as much as recall here: the redacted text is what `classifyReviewBuildFailure`
 * reads, so a rule that eats an ordinary import name or package name can turn the app's own error
 * into an unrecognised one (retried, then sent to moderators). Each rule therefore matches only the
 * runtime's own shapes, and none consumes a quote character.
 */

/**
 * A path-like run (no whitespace, quotes, `|`, `=` or `,`) with a segment that starts with
 * `kubepods` right after a `/`: a cgroup path (`0::/kubepods.slice/...`, `/kubepods/besteffort/...`).
 * A bare `kubepods-x` word with no `/` before it is left alone.
 */
const PATH_RUN = /[A-Za-z0-9_.:/@+-]+/g;
const KUBEPODS_SEGMENT = /\/kubepods/;

/** A container id as the runtimes spell it in a cgroup: `<runtime>-<64 hex>[.scope]`. */
const CONTAINER_ID = /(?:cri-containerd|crio|docker)-[0-9a-f]{64}(?:\.scope)?(?![0-9a-z])/g;

/**
 * A pod UID in UUID shape (`-` or `_` separated, the latter being the systemd cgroup spelling),
 * ONLY directly after `pod`, `pod-`, `pod_` or `pods/` -- the way it appears in a cgroup path or a
 * kubelet pod directory. A bare UUID is NOT redacted: legitimate npm / vite output carries them
 * (temp file and cache names, request ids, an import path) and they can be what makes the error
 * actionable, while outside the pod context they reveal nothing about the sandbox.
 */
const POD_UID =
  /(?<=pod|pod-|pod_|pods\/)[0-9a-f]{8}([-_])[0-9a-f]{4}\1[0-9a-f]{4}\1[0-9a-f]{4}\1[0-9a-f]{12}(?![0-9a-f])/gi;

/**
 * A build pod name, by the tail generated pod names carry: `<hex8>-<hex6>-<task>-pod`, optionally
 * `-retry<N>`. ALSO when embedded in a larger word (`x-<name>-build-pod-y` in a module specifier):
 * the whole DNS-label word that carries it is replaced. Requiring the generated hex tail keeps an
 * ordinary name that merely ends in `-<task>-pod` (an npm package, say) intact.
 */
const DNS_WORD = /[A-Za-z0-9][A-Za-z0-9-]*/g;
const BUILD_POD_NAME =
  /(?:^|-)[0-9a-f]{8}-[0-9a-f]{6}-(?:build|clone|push|scan|validate-manifest|publish|callback)-pod(?![a-z0-9])/i;

/**
 * A platform-injected environment variable NAME: `KUBERNETES_*` or `TEKTON_*`, starting a word
 * (`myKUBERNETES_FLAG` is the author's own and is kept). Other names, such as `*_SERVICE_HOST`,
 * are left alone: an app's own configuration uses them, and the error naming one is actionable.
 */
const PLATFORM_ENV_NAME = /(?<![A-Za-z0-9_])(?:KUBERNETES|TEKTON)_[A-Za-z0-9_]*/g;

/**
 * Numeric user / group ids as `id` prints them: `uid=0`, `uid=0(root)`, `gid=0(root)`,
 * `groups=0(root),1(bin)`. `groups=` goes too, or it would restate what `uid=` hid.
 */
const NUMERIC_ID = /\b(uid|gid|groups)=\d+(?:\([^()\s,]*\))?(?:,\d+(?:\([^()\s,]*\))?)*/g;

/**
 * Generic facts about the container sandbox the build ran in, which an author's own build script
 * can print into its log: cgroup paths, pod UIDs, the build pod's name, the platform's injected
 * environment variable names and the numeric user / group ids. None of it helps an author fix a
 * build.
 *
 * This is DEFENCE IN DEPTH, not a boundary: it removes these facts in the plain shapes above, and
 * an author whose build script encodes, splits or otherwise reshapes its output gets past it. The
 * sandbox itself is what must not hold anything sensitive.
 */
function redactSandboxDetails(text: string): string {
  return text
    .replace(PATH_RUN, (run) => (KUBEPODS_SEGMENT.test(run) ? CGROUP_PLACEHOLDER : run))
    .replace(CONTAINER_ID, CGROUP_PLACEHOLDER)
    .replace(POD_UID, POD_UID_PLACEHOLDER)
    .replace(DNS_WORD, (word) => (BUILD_POD_NAME.test(word) ? BUILD_HOST_PLACEHOLDER : word))
    .replace(PLATFORM_ENV_NAME, PLATFORM_ENV_PLACEHOLDER)
    .replace(NUMERIC_ID, '$1=<redacted>');
}

/** A placeholder (`<platform-env>`, `[internal-host]`, ...) cut short at the end of the text. */
const PARTIAL_PLACEHOLDER_TAIL = /(?:<[a-z-]{0,14}|\[[a-z-]{0,14})$/;

/**
 * Cut text to {@link MAX_BUILD_FAILURE_REASON_CHARS}, the marker REPLACING the tail. With
 * `placeholders`, a placeholder the cut lands inside is dropped whole rather than left half-spelt.
 */
function capExcerpt(text: string, opts: { placeholders?: boolean } = {}): string {
  if (text.length <= MAX_BUILD_FAILURE_REASON_CHARS) return text;
  const keep = MAX_BUILD_FAILURE_REASON_CHARS - BUILD_FAILURE_TRUNCATION_MARKER.length;
  let cut = text.slice(0, keep);
  if (opts.placeholders) cut = cut.replace(PARTIAL_PLACEHOLDER_TAIL, '');
  return cut.trimEnd() + BUILD_FAILURE_TRUNCATION_MARKER;
}

/**
 * The build-failure excerpt as it may be STORED and SHOWN — to the app's own team, the CLI and
 * App Assistant, never to moderators. Starting from {@link sanitizeBuildFailureReason}'s
 * printable-text guarantees, it redacts, in this order:
 *   1. credential-shaped text (`redactSecrets`, the one shape rule the preview-error store uses
 *      too): JWTs, `Bearer <token>`, `sk-`/`pk-`/`rk-` style keys, token-like query parameters;
 *   2. every `hosts` entry the caller names (the platform's own service hosts), any case, and
 *      internal host names and addresses (`*.svc[.cluster.local]`, `*.internal|local|lan`,
 *      RFC 1918 and CGNAT IPv4) -> {@link INTERNAL_HOST_PLACEHOLDER};
 *   3. a path-like run (no whitespace, quotes, `|`, `=` or `,`) containing `/kubepods`, and a
 *      container id `cri-containerd-|crio-|docker-<64 hex>[.scope]` -> {@link CGROUP_PLACEHOLDER};
 *   4. a UUID-shaped pod UID (`-` or `_` separated) directly after `pod`, `pod-`, `pod_` or
 *      `pods/` -> {@link POD_UID_PLACEHOLDER} (a bare UUID is kept);
 *   5. any `[A-Za-z0-9-]` word containing `<hex8>-<hex6>-<task>-pod` (task one of build, clone,
 *      push, scan, validate-manifest, publish, callback; optionally `-retry<N>` or any other
 *      suffix after a `-`) -> {@link BUILD_HOST_PLACEHOLDER};
 *   6. environment variable names `KUBERNETES_*` and `TEKTON_*` starting a word
 *      -> {@link PLATFORM_ENV_PLACEHOLDER};
 *   7. `uid=`, `gid=` and `groups=` followed by `<digits>[(name)]` (a comma-separated list for
 *      `groups=`) -> `uid=<redacted>`, `gid=<redacted>`, `groups=<redacted>`.
 * All of it runs over the whole bounded input; only then is the result cut, once, to
 * {@link MAX_BUILD_FAILURE_REASON_CHARS} (never through the middle of a placeholder). Pure and
 * total; `undefined` when nothing usable is left.
 *
 * Pattern redaction is defence in depth: it does not stop an author who encodes their build
 * output. The build pipeline already redacts what it sends; this is the server's own pass and
 * does not trust it.
 */
export function redactBuildFailureExcerpt(
  raw: unknown,
  opts: { hosts?: readonly (string | null | undefined)[] } = {}
): string | undefined {
  // Redact the WHOLE (bounded) text, then cut once: cutting first could leave a fragment of a
  // token at the boundary that no rule recognises any more.
  const sanitized = sanitizeUncapped(raw);
  if (!sanitized) return undefined;
  let text = redactSecrets(sanitized);
  for (const host of opts.hosts ?? []) {
    if (!host || host.length < 4) continue;
    text = text.replace(new RegExp(escapeRegExp(host), 'gi'), INTERNAL_HOST_PLACEHOLDER);
  }
  for (const pattern of INTERNAL_HOST_PATTERNS)
    text = text.replace(pattern, INTERNAL_HOST_PLACEHOLDER);
  text = capExcerpt(redactSandboxDetails(text), { placeholders: true }).trim();
  return text.length > 0 ? text : undefined;
}

/**
 * The exact `deploy_detail` string stored for a NON-successful build callback.
 *
 * DARK-SAFE CONTRACT: with no excerpt this returns `Build <status>` -- BYTE-
 * IDENTICAL to what shipped before `failureReason` existed -- so an old pipeline
 * (which never sends the field) against new civitai-web produces exactly today's
 * value. The excerpt is appended after a blank line only when one survives
 * sanitization.
 *
 * Pure + exported so both the handler and its tests derive the string the same way.
 */
export function buildFailureDeployDetail(status: string | undefined, reason: unknown): string {
  const prefix = `Build ${String(status ?? 'failed').slice(0, 60)}`;
  // The same redaction the review build's excerpt takes: one rule for every stored excerpt.
  const excerpt = redactBuildFailureExcerpt(reason);
  return excerpt ? `${prefix}\n\n${excerpt}` : prefix;
}

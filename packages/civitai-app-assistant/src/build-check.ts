/**
 * The pre-submit build check: before `submit_for_review` offers the Submit button, the open app's
 * sandbox runs the platform build's own install and build, the way the platform will after the
 * user submits, in a throwaway copy of the app. An app the platform cannot build is refused here,
 * with the failing tool's own output, so the assistant can fix it (most often a lockfile that no
 * longer matches package.json: run the install and keep the lockfile it writes) and try again.
 *
 * It mirrors the platform build recipe:
 *  - the package manager is the first word of the manifest's `buildCommand` (`npm run build` when
 *    unset); `pnpm` and `yarn` select theirs, everything else (`npm`, `vite`, `npx`) npm;
 *  - the install is strict, from the committed lockfile only, with scripts off:
 *    `npm ci --ignore-scripts`, `pnpm install --frozen-lockfile --ignore-scripts`, and for yarn
 *    `yarn install --frozen-lockfile --ignore-scripts` (yarn 1) or
 *    `YARN_ENABLE_SCRIPTS=false yarn install --immutable` (yarn 2+); a missing lockfile fails;
 *  - the build is the `buildCommand` (`npx vite build` for the bare `vite build` form), with a
 *    stamped `iframe.src` taken out of the manifest first;
 *  - the output is `outputDir`, else `dist/`, else `build/`, and it must hold an `index.html`;
 *  - an app with no package.json is static: nothing is installed or built.
 *
 * It never refuses for a reason that is about the sandbox rather than the app — no answer, a
 * timeout, a registry it cannot reach, a manifest whose `buildCommand` the platform rejects anyway
 * (the submit's own validation names that) — it says so instead, and the platform still builds the
 * app after it is submitted.
 */

/** The `buildCommand`s the platform accepts (block-manifest-validator's `BUILD_COMMAND_RE`). */
export const BUILD_CHECK_COMMAND_RE =
  /^(?:(?:npm|pnpm|yarn) run [a-zA-Z0-9:_-]+|(?:npx )?vite build)$/;

/** The sandbox's own bound on the whole check (install + build), as its `timeout_ms`. */
export const BUILD_CHECK_TIMEOUT_MS = 180_000;

/** The most lines of the failing step's output a refusal quotes. */
export const BUILD_CHECK_QUOTED_LINES = 30;
const LINE_MAX = 300;
/** How many lines from each end of a long failing log the command prints. */
const LOG_EDGE = 80;

export type BuildCheckOutcome =
  /** The install and build passed (or the app is static: nothing to build). */
  | { kind: 'passed'; static: boolean }
  /** The platform build would fail on this app: `step` failed, quoting `lines`. */
  | {
      kind: 'failed';
      step: 'lockfile' | 'install' | 'build' | 'output';
      command: string;
      lines: string[];
    }
  /** The check could not run here; `reason` says why. Never a refusal. */
  | { kind: 'skipped'; reason: string };

/** Single-quoted for sh: the whole string, with each `'` closed, escaped and reopened. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// Reads block.manifest.json and prints the resolved buildCommand and outputDir on two lines, or
// BAD for a buildCommand the platform rejects. No single quote anywhere: it is single-quoted below.
const RESOLVE_JS =
  'const fs=require("fs");let m={};' +
  'try{m=JSON.parse(fs.readFileSync("block.manifest.json","utf8"))}catch(e){}' +
  'const b=typeof m.buildCommand==="string"&&m.buildCommand.trim()?m.buildCommand.trim():"npm run build";' +
  `if(!${BUILD_CHECK_COMMAND_RE.source
    .replace(/^/, '/')
    .replace(/$/, '/')}.test(b)){console.log("BAD");process.exit(0)}` +
  'const o=typeof m.outputDir==="string"?m.outputDir.trim().replace(/\\/+$/,""):"";' +
  'console.log(b);console.log(o)';

// Takes the server-stamped iframe.src out of the copy's manifest, as the platform does before the
// tenant build (an SDK plugin rejects it). Key order is kept.
const STRIP_SRC_JS =
  'const fs=require("fs"),f="block.manifest.json";' +
  'try{const m=JSON.parse(fs.readFileSync(f,"utf8"));' +
  'if(m&&m.iframe&&typeof m.iframe==="object"&&"src" in m.iframe){delete m.iframe.src;fs.writeFileSync(f,JSON.stringify(m,null,2)+"\\n")}}catch(e){}';

/**
 * The `sandbox__run_command` command that runs the check for the app in directory `app` (already
 * checked to be a plain project name) and reports through lines starting with `mark`. It always
 * exits 0 once it starts: the verdict is in the marked lines, never the exit code.
 */
export function buildCheckCommand(app: string, mark: string): string {
  const say = (s: string) => `echo ${sq(`${mark} ${s}`)}`;
  const script = [
    `M=${sq(mark)}`,
    `cd ${sq(app)} 2>/dev/null || { ${say('skip the app directory is missing')}; exit 0; }`,
    `[ -f package.json ] || { ${say('static')}; exit 0; }`,
    // A copy a killed run left (the sandbox's timeout kill skips the EXIT trap) is swept once it
    // is older than any run can be.
    `T="\${TMPDIR:-/tmp}"; find "$T" -maxdepth 1 -name 'civitai-build-check.*' -mmin +10 -exec rm -rf {} + 2>/dev/null`,
    `D=$(mktemp -d "$T/civitai-build-check.XXXXXX") && L=$(mktemp "$T/civitai-build-check.XXXXXX") || { ${say(
      'skip no temporary directory'
    )}; exit 0; }`,
    `trap 'rm -rf "$D" "$L"' EXIT`,
    // The app as it would be submitted, without what the platform never receives from it.
    `tar -cf - --exclude=./node_modules --exclude=./.git --exclude=./dist --exclude=./build --exclude='.env*' . | tar -xf - -C "$D" || { ${say(
      'skip could not copy the app'
    )}; exit 0; }`,
    `cd "$D"`,
    `R=$(node -e ${sq(RESOLVE_JS)}) || { ${say('skip node did not run')}; exit 0; }`,
    `B=$(printf '%s\\n' "$R" | sed -n 1p); O=$(printf '%s\\n' "$R" | sed -n 2p)`,
    `[ "$B" = BAD ] && { ${say(
      'skip the manifest buildCommand is not one the platform accepts'
    )}; exit 0; }`,
    `PM="\${B%% *}"`,
    // pnpm and yarn through corepack, as the platform provisions them (it honours package.json's
    // packageManager); the one on PATH only when there is no corepack.
    `run() { case "$1" in pnpm|yarn) if command -v corepack >/dev/null 2>&1; then corepack "$@"; else "$@"; fi ;; *) "$@" ;; esac; }`,
    `lockfail() { echo "$M fail lockfile $1"; echo "$M out no $1 is committed, and the platform build installs only from it."; exit 0; }`,
    `case "$PM" in`,
    `  pnpm) [ -f pnpm-lock.yaml ] || lockfail pnpm-lock.yaml; PV=$(run pnpm --version 2>/dev/null | tail -n 1)`,
    `        [ -n "$PV" ] || { echo "$M skip pnpm did not run"; exit 0; }; I="pnpm install --frozen-lockfile --ignore-scripts" ;;`,
    `  yarn) [ -f yarn.lock ] || lockfail yarn.lock; YV=$(run yarn --version 2>/dev/null | tail -n 1) || YV=""`,
    `        case "$YV" in 1.*) I="yarn install --frozen-lockfile --ignore-scripts" ;; "") echo "$M skip yarn did not run"; exit 0 ;; *) I="YARN_ENABLE_SCRIPTS=false yarn install --immutable" ;; esac ;;`,
    `  *) [ -f package-lock.json ] || lockfail package-lock.json; I="npm ci --ignore-scripts --no-audit --no-fund" ;;`,
    `esac`,
    // The failing step's log: whole when short, else its first and last lines (npm prints its error
    // first and its usage after; a bundler prints its error last).
    `step() { S="$1"; C="$2"; shift 2; "$@" >"$L" 2>&1 && return 0; echo "$M fail $S $C"; if [ "$(wc -l <"$L")" -gt ${
      LOG_EDGE * 2
    } ]; then head -n ${LOG_EDGE} "$L"; tail -n ${LOG_EDGE} "$L"; else cat "$L"; fi | sed "s/^/$M out /"; exit 0; }`,
    `case "$I" in`,
    `  YARN_ENABLE_SCRIPTS=false*) step install "$I" env YARN_ENABLE_SCRIPTS=false sh -c 'if command -v corepack >/dev/null 2>&1; then corepack yarn install --immutable; else yarn install --immutable; fi' ;;`,
    `  *) step install "$I" run $I ;;`,
    `esac`,
    `[ -f block.manifest.json ] && node -e ${sq(STRIP_SRC_JS)}`,
    `case "$PM" in vite) step build "npx $B" npx $B ;; *) step build "$B" run $B ;; esac`,
    `if [ -n "$O" ]; then OUT="$O"; elif [ -d dist ]; then OUT=dist; elif [ -d build ]; then OUT=build; else echo "$M fail output $B"; echo "$M out the build wrote no dist/ or build/ directory, and the manifest sets no outputDir."; exit 0; fi`,
    `[ -f "$OUT/index.html" ] || { echo "$M fail output $B"; echo "$M out the build produced no $OUT/index.html."; exit 0; }`,
    say('passed'),
  ].join('\n');
  // POSIX sh whatever shell run_command uses: the script relies on word splitting ($I, $B).
  return `exec /bin/sh -c ${sq(script)}`;
}

// A failure that is about reaching a package registry, not about the app.
const NETWORK =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|ERR_PNPM_META_FETCH_FAIL)\b|getaddrinfo/;
// npm's usage text after its error, and its log pointer: not the error.
const NPM_USAGE = /^npm error (?:Clean install a project|Usage:)/;

/** What the check found, from the marked lines of its output (`buildCheckCommand`). */
export function buildCheckOutcomeOf(output: string, mark: string): BuildCheckOutcome {
  const marked = output
    .split('\n')
    .filter((line) => line.startsWith(`${mark} `))
    .map((line) => line.slice(mark.length + 1));
  if (marked.some((l) => l === 'passed')) return { kind: 'passed', static: false };
  if (marked.some((l) => l === 'static')) return { kind: 'passed', static: true };
  const skip = marked.find((l) => l.startsWith('skip '));
  if (skip) return { kind: 'skipped', reason: skip.slice('skip '.length) };
  const fail = marked.find((l) => l.startsWith('fail '));
  if (!fail) return { kind: 'skipped', reason: 'the check gave no answer' };
  const [, step = 'build', ...rest] = fail.split(' ');
  const raw = marked.filter((l) => l.startsWith('out ')).map((l) => l.slice('out '.length));
  if (/\bENOSPC\b/.test(raw.join('\n')))
    return { kind: 'skipped', reason: 'the sandbox is out of disk space' };
  if (step === 'install' && NETWORK.test(raw.join('\n')))
    return {
      kind: 'skipped',
      reason: 'the package registry could not be reached from the sandbox',
    };
  return {
    kind: 'failed',
    step: (['lockfile', 'install', 'build', 'output'] as const).find((s) => s === step) ?? 'build',
    command: rest.join(' '),
    lines: quoteLines(raw),
  };
}

/** The lines a refusal quotes: npm's error block without its usage text, else the last lines. */
function quoteLines(raw: string[]): string[] {
  // eslint-disable-next-line no-control-regex
  const clean = raw.map((l) =>
    l
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .trimEnd()
  );
  let picked: string[];
  const usage = clean.findIndex((l) => NPM_USAGE.test(l));
  if (clean.some((l) => l.startsWith('npm error'))) {
    picked = (usage >= 0 ? clean.slice(0, usage) : clean)
      .filter((l) => l.startsWith('npm error'))
      .map((l) => l.slice('npm error'.length).trim())
      .filter((l) => l !== '' && !l.startsWith('A complete log of this run'));
  } else {
    picked = clean.filter((l) => l.trim() !== '').slice(-BUILD_CHECK_QUOTED_LINES);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of picked) {
    if (seen.has(l)) continue;
    seen.add(l);
    out.push(l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)}…` : l);
    if (out.length === BUILD_CHECK_QUOTED_LINES) break;
  }
  return out;
}

const OUT_OF_SYNC =
  /are in sync|ERR_PNPM_OUTDATED_LOCKFILE|lockfile needs to be updated|YN0028|lockfile would have been modified/;

/** What `tool` is refused with when the platform build would fail on app `app`. */
export function buildCheckRefusal(
  outcome: Extract<BuildCheckOutcome, { kind: 'failed' }>,
  app: string,
  tool: string
): string {
  const quoted = outcome.lines.length
    ? `\n${outcome.lines.map((l) => `  ${l}`).join('\n')}\n`
    : ' ';
  const again = `Then run the preview check, the tests and the typecheck again, and call ${tool} again.`;
  switch (outcome.step) {
    case 'lockfile':
      return `Not ready yet. Civitai's build of this app would fail: ${
        outcome.lines[0] ?? 'its lockfile is not committed.'
      } Run \`cd ${app} && ${installFor(
        outcome.command
      )}\` so it writes one, and keep it. ${again}`;
    case 'install': {
      const sync = OUT_OF_SYNC.test(outcome.lines.join('\n'));
      return `Not ready yet. Civitai builds this app with \`${
        outcome.command
      }\`, which installs only from the lockfile, and it failed in a clean copy of the app:${quoted}${
        sync
          ? `The lockfile does not match package.json. Run \`cd ${app} && ${refreshFor(
              outcome.command
            )}\` so the lockfile is rewritten to match, and keep it.`
          : 'Fix what it says.'
      } ${again}`;
    }
    case 'build':
      return `Not ready yet. Civitai builds this app with \`${outcome.command}\` after a clean install, and it failed:${quoted}Fix what it says. ${again}`;
    default:
      return `Not ready yet. Civitai's build of this app would fail: \`${
        outcome.command
      }\` ran, but ${
        outcome.lines[0] ?? 'it produced no index.html.'
      } Make the build write its page there, or set "outputDir" in block.manifest.json to where it does. ${again}`;
  }
}

/** The install that (re)writes the lockfile, for the strict one that refused it. */
function refreshFor(command: string): string {
  if (command.startsWith('pnpm')) return 'pnpm install';
  if (command.includes('yarn')) return 'yarn install';
  return 'npm install';
}
function installFor(lockfile: string): string {
  if (lockfile === 'pnpm-lock.yaml') return 'pnpm install';
  if (lockfile === 'yarn.lock') return 'yarn install';
  return 'npm install';
}

/** What the Submit offer's note adds when the check could not run: the user hears it. */
export const buildCheckSkippedNote = (reason: string) =>
  `The pre-submit build check could not run in this app's sandbox (${reason}). Tell the user in one short sentence that Civitai builds the app after it is submitted and will show any build failure then.`;

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { stripComments } from '../../../../test/strip-comments';
import { getDeveloperRateCard } from '~/server/services/blocks/app-developer-terms.service';
import { DEVELOPER_RATE_CARD_SHOWN_ROWS } from '~/shared/constants/app-developer-terms.constants';

/**
 * Money copy must not describe a disbursement that does not run.
 *
 * Three committed assertions described an automated payout pipeline that does not exist.
 * TWO were user-visible strings — "Payouts are batched weekly" and "Will be included in
 * your next payout" — both reachable by the `appBlocksAuthor` cohort: the Earnings tab is
 * one click from the default tab on the listing editor, and /apps/revenue is linked from
 * Apps. The THIRD was a docblock claiming the earnings proc "grants it to any accepted
 * editor with a session", which is reachable by no cohort at all — it misleads the next
 * author rather than a user. The distinction is kept because this file's whole thesis is
 * that committed prose must be machine-checkable, and "three user-visible strings" would
 * have been exactly the kind of unchecked claim it exists to forbid.
 *
 * Nothing could have caught them, because each was prose agreeing only with other prose.
 * `mintPayoutForOwner` was the ONLY writer of `paidOutAt`/`payoutId` and never had a
 * production caller; the weekly `bulk-payout-block-attributions` job was registered and did
 * run, but aggregated, logged to Axiom and wrote nothing. So the cadence was invented, and
 * the copy was the only place it existed.
 *
 * 🔴 BOTH ARE NOW GONE, WHICH MAKES THE STATE GUARDS STRONGER, NOT UNNECESSARY. The mint and
 * the stub cron were removed rather than kept inert, so the STATE half below no longer asks
 * "is the rail still unwired" — it asserts the rail DOES NOT EXIST: zero references to the
 * mint in any non-test code file under `src`/`packages`/`apps`/`scripts`, and no
 * `bulk-payout-block-attributions` module and no registration of it in the job array. Each
 * half carries a positive control, because "0 occurrences" and "a scan wired to nothing" are
 * otherwise the same observation.
 *
 * 🔴 THIS ASSERTS A RELATIONSHIP, NOT A VOCABULARY, and it has both directions — the shape
 * `standaloneWordingCallSites.test.ts` uses in the next directory for the same reason.
 *
 *   SHRINK — the two user-visible sentences are pinned WHOLE and normalised. A guard that
 *   greps for a banned word ("payout", "weekly") is walked by rewording, which on a money
 *   surface is the exact failure mode: the next sentence promising a cadence will not reuse
 *   this one's vocabulary. The cost is that a cosmetic reword goes red for a non-defect.
 *   Pay it — re-reading the state guards is the point, and it makes the claim
 *   machine-readable rather than a sentence asking the next author to remember.
 *
 *   GROW — an exact ledger of the files that render settlement buckets, so a THIRD money
 *   surface on a file nobody listed also fails. The SHRINK half only ever knew about files
 *   it was told about by name, and being told about two of three is how this shipped. It is
 *   a STRUCTURAL ledger and not a cadence-phrase scan for a measured reason recorded at
 *   that test.
 *
 *   STATE — the copy is only true while the rail is unwired and the job writes nothing, so
 *   both are asserted directly rather than trusted. The rail half is an exact per-file
 *   OCCURRENCE ledger over RAW text, for the polarity reason recorded at that test.
 *
 * If you are here because you BUILT a payout rail: the `payout rail does not exist` guard is
 * the one that should have failed first. Both copy strings may then legitimately promise a
 * cadence again — update them and this file together, in that order.
 */

const REPO_ROOT = join(__dirname, '../../../..');

/**
 * Every tree a production caller could live in. `src/` alone would make the guard's own
 * headline — "no production caller" — wider than what it measures: a rail wired from
 * `packages/`, `apps/` or `scripts/` would leave it green while money moved.
 *
 * Because the ledger counts occurrences of the bare IDENTIFIER in raw text, the shapes a
 * call-shaped regex misses are covered here without a type-aware pass: a renaming import,
 * a bare callback reference (`rows.map(mintPayoutForOwner)`), `.call`/`.apply` and a
 * computed access all add an occurrence, and the import statement itself is the tripwire.
 */
const CALLER_ROOTS = ['src', 'packages', 'apps', 'scripts'];

/**
 * The trees searched for surfaces that show a user App Blocks money. The GROW half pins the
 * SET of such files, so a new one has to be looked at rather than silently inheriting — or
 * failing to inherit — the accrual disclosure the existing two carry.
 */
const MONEY_COPY_ROOTS = ['src/components/AppBlocks', 'src/components/Apps', 'src/pages/apps'];

const REVENUE_PAGE = 'src/pages/apps/revenue.tsx';
const REVENUE_PANEL = 'src/components/AppBlocks/RevenuePanel.tsx';
const EARNINGS_ROUTER = 'src/server/routers/app-collaborators.router.ts';
/** The REMOVED mint — was the only writer of `paidOutAt` / `payoutId`. */
const PAYOUT_MINT = 'mintPayoutForOwner';
/**
 * A real exported symbol from the module the mint used to live in, scanned with the SAME
 * machinery as the positive control for it. Without this, `PAYOUT_MINT`'s zero is
 * indistinguishable from a scan that matches nothing because the regex, the walk or the roots
 * are wrong.
 */
const PAYOUT_MINT_CONTROL = 'getGoodsSalesForOwner';
/** The REMOVED weekly stub cron — neither the module nor the registration may come back. */
const PAYOUT_JOB_MODULE = 'src/server/jobs/bulk-payout-block-attributions.ts';
const PAYOUT_JOB_EXPORT = 'bulkPayoutBlockAttributions';
const RUN_JOBS = 'src/pages/api/webhooks/run-jobs/[[...run]].ts';
/** A block-attribution job that IS still registered — the run-jobs read's positive control. */
const RUN_JOBS_CONTROL = 'confirmPendingBlockAttributions';

function read(relPath: string) {
  return readFileSync(join(REPO_ROOT, relPath), 'utf8');
}

/**
 * `.ts`/`.tsx` only by default, which is what the COPY ledger below wants.
 *
 * 🔴 The mint ledger passes `CODE_FILES` instead, and the difference is the point: a
 * caller could live in a `.mjs` script or a Svelte component, and a guard whose headline
 * says "anywhere a caller could live" while walking `.tsx?` alone would stay green
 * through exactly that. It is not a rounding error: the roots hold hundreds of such
 * files — Svelte sources under both `packages/civitai-ui` and `apps/*`, JS under
 * `apps/*`, and `scripts/*.mjs`.
 */
function walk(dir: string, out: string[] = [], match = /\.tsx?$/): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.next') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out, match);
    else if (match.test(entry)) out.push(full);
  }
  return out;
}

/** Every extension a production caller of the mint could be written in. */
const CODE_FILES = /\.(tsx?|jsx?|mjs|cjs|svelte)$/;

const rel = (p: string) =>
  p
    .slice(REPO_ROOT.length + 1)
    .split('\\')
    .join('/');

/**
 * 🔴 WHERE STRIPPING IS AND IS NOT USED, because the choice is polarity-dependent.
 *
 * Stripping (via the shared `test/strip-comments` — not a local copy, since that module
 * exists precisely because the technique was re-derived at a second site and lost a case)
 * is used only where the assertion is about CODE SHAPE on a file pinned by name — today just
 * the earnings router / trpc gate reads at the bottom of this file.
 *
 * It is NOT used for the mint LEDGER or the job-registration read, which scan raw text. That
 * module documents itself as biased toward over-stripping because over-stripping "turns the
 * guard RED, which is the safe direction" — true for its other callers, which assert a call IS
 * present. For a guard asserting ABSENCE the same bias turns it GREEN, so the inherited
 * argument inverts. Those scans therefore never strip, and each carries a positive control
 * that the scan can find something at all. (Raw text is also what makes the mint ledger
 * strictly stronger here: a comment merely NAMING the removed mint fails it, which is the
 * right polarity — the point is that nothing in the tree points a reader at a rail that is
 * gone.)
 */

/**
 * Flatten a JSX fragment to the text a reader sees: `{' '}` separators become spaces, tags
 * drop (keeping their children, so an anchor's label survives), whitespace collapses. The
 * page's subtitle is a fragment with an embedded `<Anchor>`, so it has no single string
 * literal to assert against — this is what makes a whole-string pin possible at all.
 */
function jsxText(block: string) {
  return block
    .replace(/\{'\s*'\}/g, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The first single-quoted string literal after a cursor, CONCATENATING a `'a' + 'b'` run.
 *
 * 🔴 The run-joining is the point, not decoration. A single-literal regex reads only the
 * first piece, so the moment prettier wraps a long string into a concatenation — which it
 * does at the print width, i.e. exactly for the sentences this file pins — the pin would
 * silently start comparing against a FRAGMENT and pass on a reworded tail. That is the
 * vacuous-green shape this file exists to prevent, arriving via the formatter.
 */
function extractSingleQuoted(src: string): string | null {
  const re = /'((?:[^'\\]|\\.)*)'/g;
  const first = re.exec(src);
  if (!first) return null;
  let out = first[1];
  let cursor = re.lastIndex;
  for (;;) {
    const joiner = /^\s*\+\s*/.exec(src.slice(cursor));
    if (!joiner) break;
    re.lastIndex = cursor + joiner[0].length;
    const next = re.exec(src);
    if (!next || next.index !== cursor + joiner[0].length) break;
    out += next[1];
    cursor = re.lastIndex;
  }
  return out;
}

/** The balanced `{...}` value of a JSX prop, so the extraction cannot run past the prop. */
function propValue(src: string, prop: string) {
  const key = `${prop}={`;
  const start = src.indexOf(key);
  if (start === -1) return null;
  let depth = 0;
  for (let i = start + key.length - 1; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start + key.length, i);
  }
  return null;
}

/**
 * The page subtitle, pinned whole. It USED to carry the two payout sentences; the redesign
 * moved them, unchanged in substance, into the "How payouts work" popover in the panel —
 * `GOODS_PAYOUT_COPY` below is the goods one, word for word, and the author-fee cadence was
 * already `AUTHOR_FEE_PAYOUT_COPY`. Pinning the now-short subtitle whole is what stops a
 * payout claim drifting back onto the page outside the guarded constants.
 */
const SUBTITLE = 'Earnings and analytics for your apps.';

/**
 * The digital-goods payout sentence, moved from the subtitle into the popover. It promises a
 * disbursement, so it is admissible only while the goods payout leg exists — asserted by
 * `the goods payout rail DOES exist` below, exactly as it was while it lived in the subtitle.
 */
const GOODS_PAYOUT_COPY =
  'Digital goods sales pay out in Buzz at the time of each settled sale, and the figures ' +
  'shown are your recorded share.';

/**
 * The author-fee card's cadence claim, pinned whole. Like the goods tooltip it PROMISES a
 * disbursement, so it is admissible only while the daily settlement job is registered on a
 * daily cron (asserted below). That the "paid" figure is the rows that job settles is proven
 * against real queries in `author-fee-earnings.pglite.test.ts`.
 */
const AUTHOR_FEE_PAYOUT_COPY =
  'Viewers pay your author fee when they run a generation in your app. Fees are paid into ' +
  'your Buzz account once a day: the fees for each day settle in a daily batch after that ' +
  'day ends, in the Buzz type the viewer paid with.';
const AUTHOR_FEE_JOB_MODULE = 'src/server/jobs/settle-block-author-fees.ts';
const AUTHOR_FEE_JOB_EXPORT = 'settleBlockAuthorFeesJob';
const AUTHOR_FEE_EARNINGS_SERVICE = 'src/server/services/blocks/author-fee-earnings.service.ts';
/**
 * What renders the card-purchase share, which is recorded but never paid out: the revenue
 * buckets' labels, and the marketplace cards' "Earning $X" chip with the `getMyApps` field and
 * card prop that fed it.
 */
const CARD_SHARE_MARKERS = [
  'Confirmed (unpaid)',
  'Paid out',
  'Earning $',
  'lifetimeShareCents',
  'ownedEarningCents',
];

/**
 * The digital-goods card's timing disclosure, pinned whole for the same reason the two
 * sentences above are: it is a claim about WHEN money moves, on a surface a user reads.
 *
 * 🔴 UNLIKE THOSE TWO, THIS ONE PROMISES A DISBURSEMENT — so it is only admissible while
 * the rail behind it exists, which is what `GOODS_PAYOUT_FN` below asserts. That pairing
 * is the whole point of this file: the three retracted claims it was written for described
 * a pipeline whose only writer had no production caller, and nothing could tell, because
 * the prose agreed only with other prose.
 */
const GOODS_TOOLTIP =
  'This rail pays out immediately in Buzz rather than settling daily like author fees. ' +
  'The figure is your recorded share of each settled sale. Reversed, refunded and ' +
  'not-yet-settled rows are all excluded.';

/**
 * 🔴 TWO MORE MONEY CLAIMS, PINNED WHOLE for the reason this file's SHRINK half exists.
 * Both shipped guarded only by a four-word substring regex in the component test, which is
 * exactly the SPELLED guard this file forbids: either could be reworded into something
 * false while staying green.
 *
 * - The blue caveat is a claim about NON-BANKABILITY. It must stay "may be": the owner's
 *   blue leg is floored, so gross blue can be non-zero while the share is entirely domain
 *   colour (see the constant's own docblock).
 * - The unavailable message asserts "this is NOT a zero", which is the whole point of
 *   having a discriminator at all. A reword that softened it back into sounding like a
 *   measured zero would undo the fix silently.
 */
const GOODS_BLUE_CAVEAT =
  'Some of these sales were paid with Blue Buzz, so part of your share may be Blue and ' +
  'cannot be withdrawn. The dollar figures are an upper bound.';

/**
 * Shortened in the redesign. The old tail — "the figures above cover your other revenue
 * only" — was FALSE in the side-by-side tile layout (nothing is above it), which is exactly
 * the kind of claim this pin exists to catch on a reword. The load-bearing half, "not a
 * report of zero", stays.
 */
const GOODS_UNAVAILABLE_MESSAGE = 'Sales couldn’t be loaded — this is not a report of zero sales.';

/** The goods payout leg — the rail the goods copy describes. */
const GOODS_SERVICE = 'src/server/services/blocks/block-goods.service.ts';
const GOODS_PAYOUT_FN = 'payBlockGoodOwner';
/**
 * The positive control for the goods-rail assertion — the mirror of `PAYOUT_MINT_CONTROL`
 * above, which controls a zero; this one controls a NON-zero. An identifier that appears in
 * that file ONLY as an awaited call, never as a declaration (it is imported from
 * `~/server/services/buzz.service`).
 *
 * ⚠️ CORRECTED. This was `readRecordedPayouts`, which is DECLARED in that same file, so a
 * bare `name(`-shaped probe matched its `export function readRecordedPayouts(` line. That
 * controlled "can this read find an identifier followed by a paren" — true of any declared
 * function — not "can this machinery observe a CALL", which is the only thing the assertion
 * claims. It could not have gone red if every call vanished while the declaration stayed. A
 * control must share the assertion's SHAPE, not merely its subject.
 */
const GOODS_PAYOUT_CONTROL = 'createMultiAccountBuzzTransaction';

describe('app earnings copy does not promise a payout pipeline that does not run', () => {
  it('sanity: every file this guard reasons about is on disk (positive control)', () => {
    // Without this, a renamed or moved file would make the assertions below pass by
    // reading an empty string / matching nothing, which is the shape of a vacuous green.
    for (const f of [
      REVENUE_PAGE,
      REVENUE_PANEL,
      EARNINGS_ROUTER,
      GOODS_SERVICE,
      AUTHOR_FEE_JOB_MODULE,
      AUTHOR_FEE_EARNINGS_SERVICE,
    ]) {
      expect(read(f).length).toBeGreaterThan(0);
    }
  });

  it('the payout rail does not exist — zero references to the mint, with a positive control', () => {
    // 🔴 The STATE half, and the one that licenses the copy below. It is deliberately its
    // own test so it fails for its OWN reason: if it lived with the copy assertions, an
    // earlier string mismatch would throw first and this would never be evaluated.
    //
    // 🔴 THIS SCANS RAW TEXT, AND THAT IS THE WHOLE DESIGN. `test/strip-comments` documents
    // itself as biased toward over-stripping because over-stripping "turns the guard RED,
    // which is the safe direction" — true for its other callers, which assert a call IS
    // present. THIS guard asserts the opposite, so for it over-stripping turns the guard
    // GREEN: a real call the stripper ate would read as "no caller". The inherited safety
    // argument INVERTS here. (Measured: a `/*` inside a `//` comment, or a regex literal
    // ending `\/`, hides real code in ~105 files across these roots — including files under
    // services/blocks/, the payout rail's own neighbourhood.)
    //
    // Scanning raw text also makes this guard wider than "no caller": a COMMENT naming the
    // mint fails it too. That is the right polarity now the mint is deleted — the failure
    // mode being prevented is a reader being pointed at a rail that is gone, exactly the
    // class of defect this file exists for. ⚠️ Its reach is CODE under these roots —
    // `.ts`/`.tsx`/`.js`/`.jsx`/`.mjs`/`.cjs`/`.svelte`. PROSE is not scanned: `.md`,
    // `.prisma` and migration `.sql` do name the mint deliberately — the Prisma docstring
    // for the table it left behind, the GA handoff tracker, and the applied migrations,
    // which are a historical record and must not be rewritten.
    const files = CALLER_ROOTS.flatMap((d) => walk(join(REPO_ROOT, d), [], CODE_FILES));
    // 🔴 WALK POSITIVE CONTROLS — EXACT PATHS, one per root and one per extension class
    // that exists in the tree (`.cjs` by probe only; there are no `.jsx` files here). A
    // misrooted or empty walk finds no mentions either, and would read as "the rail does
    // not exist" no matter what the tree holds.
    //
    // 🔴 MEMBERSHIP IS EXACT, AND MUST STAY EXACT. A prefix test
    // (`f.startsWith(<root> + '/')`) degenerates to "this root is non-empty" and stays
    // GREEN when `CODE_FILES` narrows back to `/\.tsx?$/`, i.e. when the widening this
    // ledger depends on is undone.
    const walked = new Set(files.map(rel));
    expect(files.length).toBeGreaterThan(3000);
    for (const probe of [
      REVENUE_PANEL,
      'packages/civitai-db/src/kysely.ts',
      'packages/civitai-ui/src/lib/components/selection/selection-checkbox.svelte',
      'apps/training-studio/svelte.config.js',
      'scripts/typecheck.mjs',
      'scripts/graceful-fs-patch.cjs',
    ]) {
      expect(walked.has(probe)).toBe(true);
    }
    // ...and a count for the three non-`.tsx?` classes with enough files to floor, so
    // dropping one of those extensions from `CODE_FILES` fails even if its named probe is
    // later deleted. (`.ts`/`.tsx` are floored jointly by the `files.length` assertion.)
    const byExt = (re: RegExp) => files.filter((f) => re.test(f)).length;
    expect(byExt(/\.svelte$/)).toBeGreaterThan(400);
    expect(byExt(/\.mjs$/)).toBeGreaterThan(40);
    expect(byExt(/\.js$/)).toBeGreaterThan(100);

    const countOf = (needle: string) => {
      const re = new RegExp(String.raw`\b${needle}\b`, 'g');
      const mentions = new Map<string, number>();
      for (const f of files) {
        const r = rel(f);
        if (/\.(test|spec)\.[a-z]+$/.test(r) || r.includes('__tests__/')) continue;
        const n = (readFileSync(f, 'utf8').match(re) ?? []).length;
        if (n > 0) mentions.set(r, n);
      }
      return Object.fromEntries([...mentions].sort());
    };

    // 🔴 POSITIVE CONTROL ON THE ZERO. `PAYOUT_MINT_CONTROL` is a symbol that is genuinely
    // exported from the module the mint used to live in, counted by the SAME regex over the
    // SAME file list. Without it, `{}` below is indistinguishable from a scan wired to
    // nothing — a broken regex, a bad walk or a wrong `rel()` all produce the same clean
    // pass. Asserting the control's declaring file by NAME (not just "non-empty") is what
    // makes it a control for THIS scan rather than for any scan at all.
    const control = countOf(PAYOUT_MINT_CONTROL);
    expect(Object.keys(control)).toContain(
      'src/server/services/blocks/buzz-attribution.service.ts'
    );

    // 🔴 THE LEDGER, NOW EMPTY BY CONSTRUCTION. Fails the moment any non-test CODE file
    // under these roots names the mint again — a call, an import, an alias, a callback
    // reference, `.call`/`.apply`, a computed access, or a comment. The control above is
    // what turns this `{}` into evidence rather than a coincidence.
    expect(countOf(PAYOUT_MINT)).toEqual({});
  });

  it('the weekly payout stub cron is gone — no module and no registration', () => {
    // The second half of the removal. The job used to be registered and DID run; what made
    // the cadence copy false was that its body only read and logged. It has now been
    // deleted outright, so the check is structural: the module must not exist, and the
    // `jobs` array must not name it. Membership of that array plus a cron string IS the
    // registration on this deployment — see .claude/rules/server.md, "Scheduling a job" — so the array is the authoritative place to assert the absence.
    expect(existsSync(join(REPO_ROOT, PAYOUT_JOB_MODULE))).toBe(false);

    const runJobs = read(RUN_JOBS);
    // 🔴 POSITIVE CONTROL, TWICE OVER. A zero from a file that failed to load, or whose job
    // array this guard can no longer find, is indistinguishable from a real absence. So:
    // the file is non-trivial, and a SIBLING block-attribution job that IS still registered
    // must be found by the same read. If that control ever fails, this test is measuring
    // nothing and the absence below means nothing.
    expect(runJobs.length).toBeGreaterThan(1000);
    expect(runJobs).toContain(RUN_JOBS_CONTROL);

    // Both spellings: the module path (an import) and the exported job (the array entry).
    // Raw text on purpose — a commented-out registration is still a thing to delete, and a
    // future reader should not find a half-restored wiring instruction here.
    expect(runJobs).not.toContain(PAYOUT_JOB_MODULE.replace(/^src\//, '~/').replace(/\.ts$/, ''));
    expect(runJobs).not.toContain(PAYOUT_JOB_EXPORT);
  });

  it('/apps/revenue subtitle states accrual, pinned whole', () => {
    const subtitle = propValue(read(REVENUE_PAGE), 'subtitle');
    expect(subtitle).not.toBeNull();
    expect(jsxText(subtitle!)).toBe(SUBTITLE);
  });

  it('the author-fee payout cadence is pinned whole, and rendered', () => {
    const panel = read(REVENUE_PANEL);
    const at = panel.indexOf('const AUTHOR_FEE_PAYOUT_COPY');
    expect(at).toBeGreaterThan(-1); // anchor control
    expect(extractSingleQuoted(panel.slice(at))).toBe(AUTHOR_FEE_PAYOUT_COPY);
    expect(stripComments(panel)).toMatch(/\{AUTHOR_FEE_PAYOUT_COPY\}/);
  });

  it('the goods payout sentence moved from the subtitle into the popover, pinned whole', () => {
    const panel = read(REVENUE_PANEL);
    const at = panel.indexOf('const GOODS_PAYOUT_COPY');
    expect(at).toBeGreaterThan(-1); // anchor control
    expect(extractSingleQuoted(panel.slice(at))).toBe(GOODS_PAYOUT_COPY);
    expect(stripComments(panel)).toMatch(/\{GOODS_PAYOUT_COPY\}/);
  });

  it('both payout sentences render inside the "How payouts work" popover', () => {
    // 🔴 WHERE the sentences render is the point of the move: rendered anywhere else they
    // would be the page prose the redesign removed, or dead constants. The popover's body
    // is the function `HowPayoutsWork`; both constants must be rendered from it, and the
    // revenue panel must mount it. (The browser test opens the popover and reads the text.)
    const panel = stripComments(read(REVENUE_PANEL));
    const start = panel.indexOf('export function HowPayoutsWork(');
    expect(start).toBeGreaterThan(-1); // anchor control
    const end = panel.indexOf('\nfunction ', start + 1);
    const body = panel.slice(start, end === -1 ? undefined : end);
    expect(body).toMatch(/\{AUTHOR_FEE_PAYOUT_COPY\}/);
    expect(body).toMatch(/\{GOODS_PAYOUT_COPY\}/);
    expect(panel).toMatch(/<HowPayoutsWork\s*\/>/);
  });

  it('the author-fee payout rail DOES run daily — the state that licenses that cadence', () => {
    // The job is registered (membership of the run-jobs array plus its cron IS the
    // registration) and its cron fires once a day.
    const runJobs = read(RUN_JOBS);
    expect(runJobs).toContain(RUN_JOBS_CONTROL); // the read can find a registered job
    expect(stripComments(runJobs)).toMatch(new RegExp(String.raw`\b${AUTHOR_FEE_JOB_EXPORT}\b`));
    const job = stripComments(read(AUTHOR_FEE_JOB_MODULE));
    expect(job).toMatch(
      new RegExp(
        String.raw`${AUTHOR_FEE_JOB_EXPORT}\s*=\s*createJob\(\s*'[^']+',\s*'\d+ \d+ \* \* \*'`
      )
    );
  });

  it('no author surface renders the card-purchase share, which is never paid out', () => {
    // Hidden on every author surface until a payout exists: the revenue pages, the listing
    // editor's Earnings tab and the marketplace cards' earning chip. A surface
    // that brings one back fails here and has to decide whether that share now has a payout.
    const files = MONEY_COPY_ROOTS.flatMap((d) => walk(join(REPO_ROOT, d)));
    expect(files.map(rel)).toContain(REVENUE_PANEL); // walk control
    const nonTest = (f: string) => !/\.test\.tsx?$/.test(rel(f)) && !rel(f).includes('__tests__/');
    const surfaces = files
      .filter(nonTest)
      .filter((f) => CARD_SHARE_MARKERS.some((m) => readFileSync(f, 'utf8').includes(m)))
      .map(rel);
    expect(surfaces).toEqual([]);
    // Read control: the same read-and-match finds a label the panel really renders, so the
    // empty result above is about the markers, not a scan that matches nothing.
    expect(
      readFileSync(join(REPO_ROOT, REVENUE_PANEL), 'utf8').includes('Digital goods sales')
    ).toBe(true);
  });

  it('the rate card shows only the goods split, never a card-purchase or subscription share row', () => {
    // `/apps/revenue` renders the rate card, and that is a correct disclosure only while it
    // lists the goods split alone: every other row is a share of Buzz bought through the app,
    // which is recorded but never paid out.
    expect(DEVELOPER_RATE_CARD_SHOWN_ROWS).toEqual(['goods']);
    // ...and the card is built from that list, so the pin is on what the page shows.
    expect(getDeveloperRateCard().rows.map((r) => r.row)).toEqual(['goods']);
  });

  it('the digital-goods timing disclosure is pinned whole', () => {
    const panel = read(REVENUE_PANEL);
    // Anchored to the constant that feeds the card's Tooltip, so the assertion cannot be
    // satisfied by the sentence appearing in a comment elsewhere in the file.
    const at = panel.indexOf('const GOODS_TIMING_TOOLTIP');
    // Anchor control: without it a renamed constant gives `slice(-1)` and the failure
    // reads as a copy mismatch rather than "the card this guard targets is gone".
    expect(at).toBeGreaterThan(-1);
    expect(extractSingleQuoted(panel.slice(at))).toBe(GOODS_TOOLTIP);
    // ...and it must actually be the Tooltip's label, not a dead constant. The GROW
    // lesson of this file is that a claim nothing renders is still a claim, but a claim
    // nothing renders is not the one that misleads a user — so pin the wiring too.
    // The goods tile's ⓘ. `StatTile` hands its `tooltip` to `InfoTip`, which is the Tooltip's
    // `label` — both hops pinned, so neither can be dropped without this going red. The
    // browser test hovers the ⓘ and reads the sentence whole.
    const code = stripComments(panel);
    expect(code).toMatch(/tooltip=\{GOODS_TIMING_TOOLTIP\}/);
    expect(code).toMatch(/<InfoTip label=\{tooltip\}/);
    expect(code).toMatch(/<Tooltip label=\{label\}/);
  });

  it('the two other goods money claims are pinned whole, and are rendered', () => {
    // The blue caveat and the unavailable message. Both were guarded only by a short
    // substring regex in the component test — walkable by rewording, which on a money
    // surface is this file's entire thesis.
    const panel = read(REVENUE_PANEL);

    const blueAt = panel.indexOf('const GOODS_BLUE_CAVEAT');
    expect(blueAt).toBeGreaterThan(-1); // anchor control
    expect(extractSingleQuoted(panel.slice(blueAt))).toBe(GOODS_BLUE_CAVEAT);
    // Rendered, not a dead constant: it is the TOOLTIP of the short "Sales include Blue Buzz"
    // marker now (the browser test hovers it and reads the sentence whole).
    expect(stripComments(panel)).toMatch(/tooltip=\{GOODS_BLUE_CAVEAT\}/);
    expect(stripComments(panel)).toMatch(/<Tooltip label=\{tooltip\}/);

    // Anchored past the `case` LABEL, not at the function: the label is itself a
    // single-quoted literal, so anchoring at the function name extracted `'unreadable'`
    // and compared the reason code against the sentence.
    const unavailAt = panel.indexOf("case 'unreadable':");
    expect(unavailAt).toBeGreaterThan(-1); // anchor control
    expect(extractSingleQuoted(panel.slice(unavailAt + "case 'unreadable':".length))).toBe(
      GOODS_UNAVAILABLE_MESSAGE
    );
    // ...and reachable: the card must call it, or the branch is decoration.
    expect(stripComments(panel)).toMatch(/goodsUnavailableMessage\(goodsUnavailable\)/);
  });

  it('the goods payout rail DOES exist — the one claim here that promises a disbursement', () => {
    // 🔴 THE STATE HALF FOR THE GOODS COPY, and the inverse of the mint guard above. That
    // one asserts a rail is GONE so its cadence copy must not return; this one asserts a
    // rail is WIRED, which is the only thing that licenses the subtitle and the tooltip to
    // say this rail "pays out" at all.
    //
    // ⚠️ This sentence used to quote `is credited at the time of each sale` as the claim
    // being licensed. That string was REMOVED from the product for being unsupportable —
    // the figure is an accrual a failed payout leg can leave unpaid — so the comment was
    // naming a claim that exists nowhere in the tree and telling a reader of this guard
    // the wrong thing about what it protects.
    //
    // Stripping is correct HERE and wrong above, and the difference is polarity: this
    // assertion is that a call IS present, so the stripper's documented bias toward
    // over-stripping turns it RED — the safe direction. The absence guards above must not
    // strip, for exactly the inverted reason recorded at them.
    const service = stripComments(read(GOODS_SERVICE));
    // 🔴 POSITIVE CONTROL, IN THE ASSERTION'S OWN SHAPE. A control that merely finds an
    // identifier followed by a paren is also satisfied by a DECLARATION, so it cannot
    // establish that this machinery observes a CALL — which is the only thing the assertion
    // below claims. Same `await X(` pattern, on an identifier that appears in that file only
    // as a call. If this fails, the read or the stripper is broken and the assertion below
    // means nothing.
    expect(service).toMatch(new RegExp(String.raw`await\s+${GOODS_PAYOUT_CONTROL}\s*\(`));
    // The payout leg is AWAITED somewhere in the service — a declaration alone would match
    // a bare `name(` shape, which is why the keyword is part of the pattern.
    expect(service).toMatch(new RegExp(String.raw`await\s+${GOODS_PAYOUT_FN}\s*\(`));
    // Residual gap, stated rather than papered over: this proves the leg is called from
    // somewhere in that module, not that the call is reachable from the REST purchase
    // entry point. Proving reachability needs a call graph; what makes the weaker form
    // worth having is that the defect this file documents was a writer with NO caller at
    // all, which this does catch.
  });

  it('the earnings proc keeps the developer gate', () => {
    // The invite disclosure describes what an accepted editor may read through
    // `getAppEarnings`, so if someone widens the proc to `protectedProcedure`, this fails and
    // the disclosure must be re-read.
    const router = stripComments(read(EARNINGS_ROUTER));
    expect(router).toMatch(/getAppEarnings:\s*appDeveloperProcedure/);
    const trpc = stripComments(read('src/server/trpc.ts'));
    expect(trpc).toMatch(
      /appDeveloperProcedure\s*=\s*protectedProcedure\.use\(hasAppBlocksAuthor\)/
    );
    expect(trpc).toMatch(/hasAppBlocksAuthor[\s\S]{0,400}FORBIDDEN/);
  });

  it('GROW half: the set of surfaces rendering settlement buckets is a known ledger', () => {
    // 🔴 The SHRINK half is the two whole-string pins above — they fail if either sentence is
    // reworded. This is the other direction: nothing fails when a THIRD money surface appears
    // on a file nobody listed, which is the condition that let one wrong claim become three.
    //
    // 🔴 DELIBERATELY A STRUCTURAL LEDGER, NOT A CADENCE-PHRASE SCAN. A phrase scan was
    // written first and MEASURED before being discarded: ten realistic re-promises evaded it
    // ("Payouts run weekly", "disbursed every Monday", "Funds are transferred weekly",
    // "You get paid every week"), while six TRUE statements tripped it — including
    // "Payouts are processed manually until the automated rail lands" and anything using
    // "will be paid". It also read raw text, so a comment quoting the retracted sentence as
    // documentation would have failed the build, which is the unlandable-guard shape that
    // gets a guard deleted rather than obeyed. English cadence is not a regex problem.
    //
    // What IS checkable is the population. These two bucket labels are the author-fee
    // settlement vocabulary, so they are a reliable marker for "this file shows a user money
    // that may or may not have been disbursed". A second such surface fails here, and its
    // author then has to decide — consciously — whether it needs the cadence disclosure.
    const BUCKET_LABELS = ['Pending payout', 'Paid to you'];
    //
    // 🔴 THE GOODS RAIL HAS ITS OWN SETTLEMENT VOCABULARY, and this half of the guard was
    // blind to it. `BUCKET_LABELS` is the author-fee rail's; `GoodsSalesCard` shares
    // neither string, so extracting it into its own file — the obvious next refactor —
    // would have dropped it from this ledger silently, and a future goods surface on a new
    // file would be invisible to the very check written to catch that. A second marker,
    // OR-ed into the same population, so the ledger covers both rails rather than one.
    const GOODS_LABELS = ['Digital goods sales', 'reversed or refunded'];
    const files = MONEY_COPY_ROOTS.flatMap((d) => walk(join(REPO_ROOT, d)));
    // Walk positive control: an empty walk yields an empty set, which would "equal" nothing
    // and pass if the expectation below were also empty. It is not — but prove the walk ran.
    expect(files.length).toBeGreaterThan(50);
    expect(files.map(rel)).toContain(REVENUE_PANEL);

    const surfaces = files
      .filter((f) => !/\.test\.tsx?$/.test(rel(f)) && !rel(f).includes('__tests__/'))
      .filter((f) => {
        const src = readFileSync(f, 'utf8');
        return (
          BUCKET_LABELS.every((l) => src.includes(l)) || GOODS_LABELS.every((l) => src.includes(l))
        );
      })
      .map(rel)
      .sort();

    // Non-empty by construction, so this cannot be a vacuous "no matches" pass.
    expect(surfaces).toEqual([REVENUE_PANEL]);

    // 🔴 CONTROL ON THE SECOND MARKER. Without this the `||` arm could match nothing —
    // a typo'd label, a reworded card — and the expectation above would still pass on the
    // first arm alone, leaving the goods rail unledgered exactly as it was before. Assert
    // that the goods marker, on its own, finds the surface it was added for.
    const goodsSurfaces = files
      .filter((f) => !/\.test\.tsx?$/.test(rel(f)) && !rel(f).includes('__tests__/'))
      .filter((f) => GOODS_LABELS.every((l) => readFileSync(f, 'utf8').includes(l)))
      .map(rel);
    expect(goodsSurfaces).toEqual([REVENUE_PANEL]);
  });
});

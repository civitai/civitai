/**
 * Shared primitives for SOURCE-TEXT structural guards over a tRPC router.
 *
 * Several `no-*.test.ts` guards answer the same two questions about
 * `blocks.router.ts` — "which declaration encloses this offset?" and "does THAT
 * declaration's body contain X?" — because the call sites they police live
 * inside a ~9,000-line router whose handlers cannot be invoked without the whole
 * orchestrator + auth stack. Each had rolled its own copy.
 *
 * 🔴 THE COPIES WERE NOT MERELY UNTIDY — THEY MADE A GUARD'S OWN CLAIM FALSE.
 * `no-direct-block-budget-claim-read.test.ts` states that its split "is the same
 * discriminator `no-divergent-author-fee-base.test.ts` ledgers each site's role
 * with, so a quote that moved between them is red in BOTH files". Two
 * independent regexes cannot support that sentence: the first person to fix one
 * leaves the other wrong, and the two guards then disagree about which paths
 * exist while both stay green. One module, one discriminator, one fix site.
 *
 * NOT a `.test.ts` file and not under a guard directory, so it is collected by no
 * project and is not a `src/server/services/__tests__/no-*.test.ts` guard, and
 * neither guard file moves.
 */

/**
 * THE MONEY PRIMITIVES a router region may contain — the complete set of calls
 * that move or commit a viewer's Buzz on the App Blocks generation paths.
 *
 * 🔴 IT IS THE *RESERVATION* PRIMITIVES THAT MAKE THIS LIST A GUARD RATHER THAN A
 * GESTURE, AND THEY WERE MISSING. The list carried only `chargeBlockAuthorFee(`
 * and `reserveAppSpend(`, so a mutant inserting
 * `await reserveBlockBuzzSpendForClaims(claims, userId, 999);` into the
 * DISCLOSING `estimateStepWorkflow` region SURVIVED the whole battery, with the
 * test literally named "a DISCLOSING quote reserves nothing and charges nothing"
 * reporting ✓. `reserveDevSessionBuzz(` survived identically.
 *
 * Measured twice, and the second run is the one that isolates the cause: first at
 * 821/821 on the revision that carried the two-entry list, then re-measured here
 * by narrowing this constant BACK to those two entries with everything else
 * current — the same mutant again went undetected by every role guard in both
 * files (733 tests, the sole failure being the completeness guard below, which
 * fires on the narrowing itself). So the blindness is this list, not the guards
 * that read it.
 *
 * A guard whose name says "reserves nothing" while its body knows only two of
 * four reservation primitives reads as coverage and provides none.
 *
 * 🔴 SO DO NOT CURATE THIS LIST. Its membership rule is the `MONEY_IDENTIFIER`
 * pattern documented below, enforced by the completeness guard in
 * `no-divergent-author-fee-base.test.ts`: every identifier that pattern finds
 * in the router is either HERE or in that guard's `NOT_MONEY` with a stated
 * reason. An earlier revision of this paragraph said the list was "the three
 * reservations the folded fee must be taken with, plus the charge" — four
 * entries. That was true when written and was falsified by the very next
 * commit, which grew it to fifteen; it is recorded here because pruning back
 * to a hand-picked four is precisely the defect this module exists to prevent,
 * and the stale sentence was an instruction to commit it.
 *
 * Both guards that classify a quote site read the list from HERE so the two
 * cannot drift: a primitive added to one copy and not the other is exactly how
 * a region check goes quietly blind.
 *
 * ⚠️ IT DESCRIBES WHAT A ROUTER REGION CAN CONTAIN, NOT EVERY WAY MONEY MOVES.
 * `accrueBlockAuthorFee` is deliberately absent: it is called by
 * `chargeBlockAuthorFee` INSIDE the service, so no router region can contain it
 * and a marker for it would assert something this corpus cannot see.
 */
export const MONEY_MARKERS = [
  'chargeAppSpendOverage(',
  'chargeBlockAuthorFee(',
  'chargeDevSessionOverage(',
  // customComfy's refund of the reservation, app and dev-session legs together.
  'refundAllLegs(',
  'refundAppSpend(',
  'refundBlockBuzzReservation(',
  'refundBlockBuzzSpend(',
  'refundDevSessionBuzz(',
  'reserveAppSpend(',
  'reserveBlockBuzzSpend(',
  'reserveBlockBuzzSpendForClaims(',
  'reserveConsentBudgetSpend(',
  'reserveCumulativeBuzzKey(',
  'reserveDevSessionBuzz(',
  // The PRIVATE-RUN cumulative ceiling, per-(viewer, appBlockId). A money primitive by
  // the same test as its run-for-real sibling below: it COMMITS the viewer's Buzz
  // against a cap, so a disclosing estimate region that reached it would be reserving.
  'reservePrivateRunBuzzSpend(',
  'reserveReviewRunForRealBuzzSpend(',
  'reserveStaffActAsLegs(',
  'chargeStaffActAsOverage(',
  // Recipe runner spend: the Redis legs, the ledger attempt, and their refunds.
  'reservePlatformAndConsentLegs(',
  'reserveRunnerAttempt(',
  'reserveRunnerLeg(',
  'refundRunnerLeg(',
  // Delegate agent spend: the ledger attempt under the user's offline cap, and its reserve leg.
  'reserveDelegateAttempt(',
  'reserveDelegateLeg(',
  'settleCustomComfySpend(',
] as const;

/**
 * The NAMING SHAPE every money primitive in this router follows, so the list
 * above can be checked against the router instead of maintained by hand.
 *
 * 🔴 A HAND-MAINTAINED LIST IS THE BUG, NOT THE FIX. The list was four entries
 * and a mutant used a FIFTH primitive — `reserveBlockBuzzSpend(`, a module-level
 * function in the same file with `userId` already in scope — to reserve on a
 * DISCLOSING estimate arm, surviving the whole battery under a guard titled "a
 * DISCLOSING quote reserves nothing and charges nothing". The list had already
 * been widened once, from two entries, for a mutant of exactly that shape. A
 * third hand-widening would have the same half-life.
 *
 * So `no-divergent-author-fee-base.test.ts` derives the population with this
 * pattern and requires every identifier it finds to be classified — either a
 * marker here, or an explicit exclusion carrying a reason. A new money helper
 * added to the router is red until someone says which it is.
 */
export const MONEY_IDENTIFIER = /\b((?:reserve|charge|refund|settle|debit|credit)[A-Z]\w*)\(/g;

/**
 * 🔴 THE THREE WAYS THE VERIFIED PRIVATE-RUN CLAIM REACHES A CONSUMER, each named once so
 * two ledgers can compose DIFFERENT accepted sets from ONE definition of each string.
 *
 * ── PINNED AS WHOLE STRINGS, NOT AS THE FIELD NAME ──────────────────────────
 * `toContain('privateRun')` would be satisfied by `privateRun: false`, `privateRun: true`,
 * or a local that has drifted from the claim — three spellings that each disable the arm
 * (or wrongly enable it) while reading as correctly wired. The claim is the only value an
 * RS256 signature has vouched for.
 *
 * ── AND A SINGLE SHARED *SET* WAS THE WRONG FIX, WHICH IS WHY THERE ARE TWO ─
 * ⚠️ These were first unified into one three-member list, on the reasoning that two ledgers
 * reading the same router text must agree. They must agree on what each STRING MEANS; they
 * must NOT agree on which strings are ADMISSIBLE, because their populations differ. The
 * router ledger governs sites where the claims object is always in scope, so admitting the
 * bare-local spelling there LOOSENED the stricter of the two guards: an arbitrary local
 * named `privateRun`, with no provenance requirement, would have satisfied its per-site
 * check. Zero instances existed, so this was the hazard the next router arm turns into a
 * bug rather than a live defect — found by a round-2 delta audit of the de-duplication
 * itself.
 *
 * ── WHY THEY CANNOT DOUBLE-COUNT ────────────────────────────────────────────
 * No member is a substring of another, which is what lets a caller SUM occurrences across a
 * set and still get an exact total. Pinned in this module's own test.
 */
export const THREADED_FROM_CLAIMS = 'privateRun: claims.privateRun === true';

/** The same, where the verified claims arrive on an options bag rather than a local. */
export const THREADED_FROM_OPTS_CLAIMS = 'privateRun: opts.claims.privateRun === true';

/**
 * 🔴 THE LOOSEST SPELLING, ADMISSIBLE IN EXACTLY ONE PLACE. The two storage writers never
 * see the claims object — the token is verified once, by the resolver that hands them their
 * context — so they can only thread a local. That local's PROVENANCE is therefore ledgered
 * separately (the resolver must derive it from `claims.privateRun` on every return branch),
 * because this string alone says nothing about where the value came from.
 */
export const THREADED_FROM_VERIFIED_LOCAL = 'privateRun: privateRun === true';

/**
 * What the ROUTER ledger accepts. Deliberately EXCLUDES the bare-local spelling: every
 * governed router site has the claims object in scope, so a local there would be a
 * provenance-free value nothing constrains.
 *
 * ⚠️ THE COST IS NAMED WHERE THE TRADE IS MADE. Splitting the sets re-admits one narrow
 * failure the single-list version had removed: a router writer using the storage-only
 * spelling reddens the sibling ledger's exact TOTAL with "add it to LEDGER", which is the
 * wrong fix. It also reddens that file's per-site check, which names the accepted router
 * spellings — so the right answer is one line away. Taken deliberately, because the single
 * list made the stricter ledger the more permissive one, and a permissive guard is worse
 * than an imprecise message.
 */
export const ROUTER_THREADED_SPELLINGS = [THREADED_FROM_CLAIMS, THREADED_FROM_OPTS_CLAIMS] as const;

/**
 * What the CROSS-FILE ledger accepts — the router's two, plus the storage path's local.
 * Strictly a superset, so the router ledger can never be the more permissive of the two.
 */
export const ALL_THREADED_SPELLINGS = [
  ...ROUTER_THREADED_SPELLINGS,
  THREADED_FROM_VERIFIED_LOCAL,
] as const;

/**
 * Count occurrences of the given accepted spellings across a whole source text.
 *
 * 🔴 THE SET IS A PARAMETER, NOT A DEFAULT, so a caller cannot silently get the wider one.
 * A ledger asserting an EXACT total against its own population must count exactly the
 * spellings that population is allowed to use; counting a wider set would make the total
 * pass for a site the per-site check rejects.
 *
 * 🔴 EXACT ONLY BECAUSE THE SPELLINGS ARE PAIRWISE NON-OVERLAPPING — proven in this
 * module's test, not assumed at each call site.
 */
export function countPrivateRunThreading(source: string, spellings: readonly string[]): number {
  return spellings.reduce((n, t) => n + (source.split(t).length - 1), 0);
}

/** Every money-primitive identifier `source` calls, bare (no paren), sorted. */
export function moneyIdentifiersIn(source: string): string[] {
  MONEY_IDENTIFIER.lastIndex = 0;
  return [...new Set([...source.matchAll(MONEY_IDENTIFIER)].map((m) => m[1]))].sort();
}

export type QuoteRole = 'reserving' | 'disclosing';

/** Which of the money primitives `region` actually contains, in list order. */
export function moneyMarkersIn(region: string): string[] {
  return MONEY_MARKERS.filter((marker) => region.includes(marker));
}

/**
 * The role a region's own CONTENT implies — `'reserving'` when it touches ANY
 * money primitive, `'disclosing'` when it touches NONE.
 *
 * 🔴 THIS IS THE STRUCTURAL ANSWER, AND IT EXISTS BECAUSE THE OTHER ONE WAS
 * SPELLED. `no-direct-block-budget-claim-read.test.ts` split the same population
 * with `owner.startsWith('submit')` / `'estimate'` — a classification by what a
 * function is CALLED. A reserving quote grown inside any `estimate*`-named
 * function is then scored DISCLOSING and silently dropped from the comparison it
 * was supposed to be on one side of; the guard's "neither bucket" assertion
 * catches a name matching no prefix, never a name matching the WRONG one.
 *
 * 🔴 "ANY", NOT "ALL" — AND THE ALL-VERSION IS WHAT KEPT THE MARKER LIST SHORT.
 * This first read `found === MONEY_MARKERS.length`, which silently capped the
 * list at the INTERSECTION of the reserving regions: measured, `submitWorkflow`
 * calls 7 of the 15 primitives and `submitStepWorkflow` calls 9, so adding any
 * primitive the other one lacks turned correct code red. The list could not be
 * completed while that definition stood, which is why a fifth primitive walked
 * straight through it.
 *
 * The asymmetry is deliberate and it is where the strength lives: DISCLOSING is
 * the strong claim — zero money primitives of any kind, the property that makes
 * an estimate arm safe — while RESERVING is only "moves money at all". WHICH
 * primitives a reserving path must use is a per-path fact, pinned per path in
 * `no-divergent-author-fee-base.test.ts` (the fee must be folded into the number
 * all three reservations read) rather than flattened into one list here.
 */
export function structuralQuoteRole(region: string): QuoteRole {
  return moneyMarkersIn(region).length > 0 ? 'reserving' : 'disclosing';
}

/**
 * A declaration this walk recognises: a module-level `async function name(` or a
 * two-space-indented `  name: <anything>Procedure`.
 *
 * 🔴 `\w+Procedure`, NOT `(?:public|protected)Procedure`. `blocks.router.ts` also
 * declares `moderatorProcedure` and `appDeveloperProcedure` handlers, and an
 * offset inside one of those resolved to the PREVIOUS public/protected procedure
 * — so a region swallowed every declaration up to the next one it happened to
 * know. That silently attributes a call site to a path it is not in, which is the
 * one failure mode a structural ledger cannot survive.
 *
 * ⚠️ MEASURED ON COMMENT-BLANKED SOURCE, AND THE POPULATION IS NAMED because an
 * earlier note here said "147 of 189 two-space keys" — which counted every
 * two-space `name:` key, most of which are not procedures at all, and so was not
 * a statement about this regex. Of the **75** two-space `*Procedure` keys the
 * narrow form catches **41**, leaving **34** that resolved to the wrong path.
 * Whole-file totals (async fns + procedure keys): **105** wide, **71** narrow.
 */
const DECL = /^(?:async function (\w+)\(| {2}(\w+): \w+Procedure)/gm;

export type SourceDecl = { name: string; at: number };

/** Every declaration in `source`, in file order, with its offset. */
export function sourceDecls(source: string): SourceDecl[] {
  DECL.lastIndex = 0;
  const decls: SourceDecl[] = [];
  for (;;) {
    const m = DECL.exec(source);
    if (!m) break;
    decls.push({ name: m[1] ?? m[2], at: m.index });
  }
  return decls;
}

/** The nearest declaration enclosing `offset`, or `'<module scope>'`. */
export function enclosingDecl(source: string, offset: number): string {
  let name = '<module scope>';
  for (const d of sourceDecls(source)) {
    if (d.at >= offset) break;
    name = d.name;
  }
  return name;
}

/**
 * `source` sliced into one region per declaration, keyed by name. A region runs
 * from its own declaration to the next, so "does THIS path reserve / charge?" is
 * answerable by substring instead of by eye.
 */
export function declRegions(source: string): Map<string, string> {
  const decls = sourceDecls(source);
  const regions = new Map<string, string>();
  decls.forEach((d, i) => {
    regions.set(d.name, source.slice(d.at, decls[i + 1]?.at ?? source.length));
  });
  return regions;
}

/**
 * Blank every comment, preserving byte offsets and newlines so an offset-keyed
 * walk over the result still lines up with the original.
 *
 * 🔴 A STRUCTURAL GUARD THAT READS RAW SOURCE IS WALKABLE BY A COMMENT, IN BOTH
 * DIRECTIONS, AND BOTH WERE DEMONSTRATED ON THIS ROUTER:
 *   · FAIL-OPEN — commenting a call out (`// await chargeBlockAuthorFee({`)
 *     leaves every guard that looks for it GREEN, while the fee is still quoted,
 *     still folded into the reservation and still shown to the viewer, and is
 *     never debited or accrued. Four guards naming that exact property survived
 *     it, including an `await`-adjacency check whose 6-byte lookbehind matches
 *     `// await ` just as well as `await `.
 *   · FAIL-CLOSED — prose in a docblock that merely MENTIONS `chargeBlockAuthorFee(`
 *     turns a region check red with no behaviour change at all. The router's own
 *     new docblocks discuss these functions by name inside the estimate regions.
 *
 * A backslash always consumes the next character in every context, so an escaped
 * slash inside a regex literal cannot be mistaken for a line comment — the
 * fail-OPEN direction, handled rather than assumed. String literals are skipped
 * whole so a `//` inside a URL is not treated as a comment.
 *
 * 🔴 CALLERS MUST STILL ASSERT A POSITIVE CONTROL. A stripper that ate real code
 * would make every guard vacuously green, so each consumer re-asserts that the
 * call sites it governs are still FOUND after stripping.
 */
export function blankComments(source: string): string {
  const out = source.split('');
  let i = 0;
  const blank = (from: number, to: number) => {
    for (let j = from; j < to && j < out.length; j += 1) {
      if (out[j] !== '\n') out[j] = ' ';
    }
  };
  while (i < source.length) {
    const c = source[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i += 1;
      while (i < source.length) {
        // 🔴 A `'` OR `"` SCAN STOPS AT A NEWLINE; ONLY A BACKTICK MAY SPAN LINES.
        // Neither of the two single-line string forms can contain a raw newline in
        // JS, so hitting one means this was never a string opener — almost always
        // a quote inside a REGEX CHARACTER CLASS (`/['"]/`, `.replace(/"/g, …)`),
        // which this walk does not lex. Without the bound the scan ran to the next
        // matching quote ANYWHERE IN THE FILE, and everything between was skipped:
        // fail-CLOSED where a comment in that span survived and reddened a region
        // check, but fail-OPEN where the walk resumed inside a real string
        // containing `//` (a URL) and blanked live code as if it were a comment.
        //
        // Bounding it makes a desync self-heal within one line instead of running
        // to EOF. That matters most for the consumer whose corpus is every
        // production file under `src/`, where a file silently emptied of the token
        // it is scanned for just drops out of the population with nothing to see.
        if (quote !== '`' && source[i] === '\n') break;
        if (source[i] === '\\') i += 2;
        else if (source[i] === quote) {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      blank(i, end === -1 ? source.length : end);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/**
 * Every `<opener>` … `}` argument object in a router source, brace-matched from the
 * argument object's `{` to its match so a nested object literal — and every call
 * site here has several — cannot end the slice early. `opener` is the call text up
 * to and including that `{`, e.g. `'recordSpendAttribution({'`.
 *
 * 🔴 IT LIVES HERE BECAUSE TWO MONEY LEDGERS DEPEND ON IT, WHICH IS THIS MODULE'S
 * WHOLE THESIS. `no-divergent-author-fee-base.test.ts` and
 * `no-unthreaded-private-run-claim.test.ts` both decide *what counts as a call
 * site* on the `recordSpendAttribution` population with this walk. While each kept
 * its own copy, a fix to one — handling `await fn(\n  {`, or a template literal
 * containing `{` — left the other silently mis-counting, and BOTH stayed green.
 * That is the identical failure the header above records for `enclosingDecl`.
 *
 * The second guard was authored with a local copy and the stated reason that "a
 * shared helper whose semantics one of the two needed to change would silently
 * weaken the other". That is backwards, and the header above is the refutation: a
 * divergent need is a SECOND EXPORTED FUNCTION, not a pre-emptive fork. This walk
 * carries no ledger-specific semantics at all — no money list, no role
 * discriminator — so it is the most reusable thing in either file.
 *
 * 🔴 IT IS A LEXER, NOT A PARSER, AND CALLERS MUST NOT READ ITS SLICES AS
 * STRUCTURE. A returned slice contains the argument object's nested objects and
 * nested calls too, so a bare `slice.includes('field: value')` is satisfied by a
 * match at ANY depth — including inside a nested call's own argument object, which
 * is a real way to walk past a wiring guard. A caller asserting that a field is
 * present *on the argument object itself* must filter by depth; see
 * `topLevelPropertyText`.
 *
 * 🔴 CALLERS MUST ASSERT A POSITIVE CONTROL. A misspelled `opener` returns `[]`,
 * and every `every(...)` over an empty array is vacuously true — a fully green
 * guard covering nothing.
 */
export function callSites(source: string, opener: string): string[] {
  const sites: string[] = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf(opener, from);
    if (start === -1) break;
    let depth = 0;
    let i = start + opener.length - 1;
    for (; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    sites.push(source.slice(start, i + 1));
    from = i + 1;
  }
  return sites;
}

/**
 * The text of a `callSites` slice that sits at the argument object's OWN depth,
 * with every nested object and nested call's contents blanked out.
 *
 * 🔴 THIS IS THE DIFFERENCE BETWEEN "THE FIELD IS WIRED" AND "THE FIELD APPEARS
 * SOMEWHERE IN THIS CALL". Without it, a wiring guard that greps a slice for
 * `foo: claims.foo === true` is satisfied by
 * `recordSpendAttribution({ …, opts: build({ foo: claims.foo === true }), … })`
 * — the top-level field absent, the guard green. That is the
 * field-exists-but-nothing-branches-on-it failure these guards exist to prevent,
 * one nesting level down.
 *
 * Nested spans are replaced with spaces rather than removed so that offsets into
 * the returned string still line up with the input slice.
 *
 * Pass a slice from `callSites`, i.e. starting at the call text and containing the
 * matching `}`. Feed it comment-blanked source (`blankComments`) first, or a brace
 * inside a comment will desync the depth count.
 *
 * ⚠️ IT IS A DEPTH COUNTER, NOT A LEXER, AND STRINGS ARE THE UNCOVERED CASE.
 * `blankComments` blanks comments but deliberately does NOT blank string CONTENTS, so
 * an unbalanced bracket inside a string literal, template literal or regex character
 * class shifts the count. The two directions are not equally safe: an unbalanced
 * OPENER inflates depth and blanks live code, which fails RED (loud, safe); an
 * unbalanced CLOSER deflates it and could let a nested field read as top-level, which
 * fails GREEN. No governed call site contains either today — checked — but a consumer
 * adding a population whose arguments carry such a string must not assume this holds.
 */
export function topLevelPropertyText(site: string): string {
  const open = site.indexOf('{');
  if (open === -1) return '';
  const out = site.split('');
  let depth = 0;
  for (let i = open; i < site.length; i += 1) {
    const c = site[i];
    if (c === '{' || c === '(' || c === '[') {
      depth += 1;
      // The argument object's own braces stay; everything deeper is blanked. No
      // `!== '\n'` guard on these two branches — a bracket character cannot be a
      // newline, and `tsc` rejects the comparison as provably false. (`src/test-utils`
      // is NOT under `__tests__`, so it IS typechecked; that is what caught it.)
      if (depth > 1) out[i] = ' ';
      continue;
    }
    if (c === '}' || c === ')' || c === ']') {
      if (depth > 1) out[i] = ' ';
      depth -= 1;
      continue;
    }
    if (depth > 1 && out[i] !== '\n') out[i] = ' ';
  }
  return out.join('');
}

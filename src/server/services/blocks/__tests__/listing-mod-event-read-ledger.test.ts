import { globSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { LISTING_STATUS_CHANGING_MODERATION_ACTIONS } from '~/server/services/blocks/app-listing-owner-unpublish';

/**
 * 🔴 A LEDGER OF EVERY READ OF `AppListingModerationEvent`, AND WHAT EACH ONE ASKS.
 *
 * WHY THIS EXISTS. "Which moderation event explains why this listing is `removed`?" is
 * answered by the MOST-RECENT event whose action actually WRITES `app_listings.status`.
 * `LISTING_STATUS_CHANGING_MODERATION_ACTIONS` is that set, and it is supposed to have ONE
 * spelling. It did not: the predicate was open-coded, and each round of review found
 * another copy — TWO of them unfiltered, one of those in raw SQL where no behavioural test
 * could see it. Every unfiltered copy fails the same way and in the same direction: a
 * moderator's `message-owner` ("fix X and republish"), a `claim`, or a `report-resolve` is
 * newer than the owner's own `owner-unpublish`, so the page tells the owner a moderator
 * removed a listing the server would happily republish.
 *
 * 🔴 TWO DIFFERENT COUNTING BASES APPEAR IN THIS ARC — do not read either as the other.
 *   (a) READ SITES IN THIS LEDGER: **9** — the direct reads of the table that the scanner
 *       below finds under `src/**` excluding tests. 4 `filtered` + 1 `full-timeline` + 1
 *       `rating-review` + 1 `moderator-edit` + 1 `ever-live` + 1 `storage-doc-log`. This
 *       is the number the assertions here are about, and it is measured, not asserted from
 *       memory: the scanner reports it on every run.
 *   (b) OPEN-CODED COPIES FOUND ACROSS THE ARC: a running tally kept by the review rounds,
 *       which also counted DELEGATING callers of `readLastModerationAction`, not only
 *       direct table reads. That tally is where the "sixth copy" / "seventh copy" labels on
 *       two ledger entries below come from. It is history, not a count of anything in this
 *       file, and it is deliberately NOT reconciled with (a).
 *
 * 🔴 THIS PINS A RELATIONSHIP, NOT A COMPONENT — which is the point. Each of those read
 * sites was individually reviewed and individually tested; the defect lived in the SEAM, in
 * the fact that nobody owned the SET of readers. So this asserts the whole set: it fails
 * when a SIXTH read appears (an unclassified reader) AND when one disappears (a stale ledger
 * entry, the direction allowlists routinely get wrong).
 *
 * 🔴 IT IS STRUCTURAL, SO IT IS NOT SUFFICIENT ON ITS OWN. It proves each `filtered` reader
 * MENTIONS the constant near its read; it cannot prove the mention is wired correctly — a
 * structural check type-checks straight past a wrong argument. The behavioural half lives
 * with each reader (`app-listing-owner-unpublish.test.ts`,
 * `blocks.router.listMyPublishRequests.test.ts`, `app-access.my-app-listings-moderation
 * .test.ts`, and the whole-SQL-text pin in `offsite-listing.edit.service.test.ts`). Both
 * halves are needed; neither replaces the other.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

/** A Prisma read, or the raw-SQL read, of the moderation-event table. */
const READ_PATTERNS = [
  /appListingModerationEvent\s*\.\s*(?:findFirst|findMany|findUnique|findUniqueOrThrow|findFirstOrThrow|aggregate|groupBy)\b/g,
  /\bFROM\s+app_listing_moderation_events\b/g,
];

/**
 * Strip comments before ANY proximity check.
 *
 * 🔴 LOAD-BEARING. Every filtered read below is documented with a comment naming the
 * constant. Without this, the "the constant appears near the read" assertion is satisfied by
 * the PROSE, and deleting the actual `action: { in: … }` clause would leave the guard green
 * — the exact "a word another feature can spell" failure. Verified by the negative controls
 * at the bottom: a file whose ONLY mention is in a comment is reported as unfiltered.
 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** Lines (1-based) in `src` at which a moderation-event read appears. */
function readLines(src: string): number[] {
  const lines: number[] = [];
  for (const re of READ_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) lines.push(src.slice(0, m.index).split('\n').length);
  }
  return [...new Set(lines)].sort((a, b) => a - b);
}

/**
 * Does a read at `line` carry the shared constant within the statement around it?
 *
 * A window rather than an exact parse: the constant is spread into a `where` (Prisma) or a
 * `Prisma.join` (raw SQL) a handful of lines from the call, and a paren-balancing extractor
 * is the fragile thing this deliberately avoids.
 */
const WINDOW = 14;
function readIsFiltered(strippedLines: string[], line: number): boolean {
  const window = strippedLines.slice(Math.max(0, line - 1 - 2), line - 1 + WINDOW).join('\n');
  return window.includes('LISTING_STATUS_CHANGING_MODERATION_ACTIONS');
}

type Kind =
  | 'filtered'
  | 'full-timeline'
  | 'rating-review'
  | 'moderator-edit'
  | 'ever-live'
  | 'storage-doc-log';

/**
 * 🔴 THE LEDGER. Every non-test read of `AppListingModerationEvent` in the repo, and what
 * question it asks. Adding a reader means adding a line here and stating which it is.
 *
 * There are NINE entries, which is the read-site count — basis (a) in the header. The
 * "sixth copy" / "seventh copy" labels in two `why` strings are basis (b), the arc-wide
 * open-coded-copy tally; they are provenance, not a position in this list.
 *
 * `filtered`      — asks "what explains this removal?"; MUST restrict to
 *                   `LISTING_STATUS_CHANGING_MODERATION_ACTIONS`.
 * `full-timeline` — renders the audit history; deliberately reads EVERY action, because a
 *                   `message-owner` is precisely what the owner is meant to see there.
 * `rating-review` — asks "what rating did this listing's newest review decide?"; reads
 *                   `rating-change` events only, so a status event can never answer it.
 * `moderator-edit` — asks "what did this moderator last save to this revision?"; reads
 *                   `moderator-edit` events only.
 * `ever-live`     — asks "was this listing ever live?"; ANY event says yes, because every
 *                   moderation action applies to a listing that was live. Must NOT restrict to
 *                   the status set: the auth hub's copy of the rule counts every action.
 * `storage-doc-log` — asks "what did moderators do to this app's STORED DOCUMENTS?"; reads the
 *                   document-store actions (`DOC_STORE_MOD_ACTIONS`) only, never a status event.
 */
const LEDGER: Record<string, { kind: Kind; why: string }> = {
  'src/server/services/blocks/app-listing-owner-unpublish.ts': {
    kind: 'filtered',
    why: 'readLastModerationAction — the canonical predicate every other filtered reader defers to.',
  },
  'src/server/services/blocks/app-access.service.ts': {
    kind: 'filtered',
    why: 'listMyAppListings — batched last-action per removed listing, drives the Republish affordance on /apps/mine.',
  },
  'src/server/routers/blocks.router.ts': {
    kind: 'filtered',
    why: 'listMyPublishRequests — same affordance for on-site apps. Was UNFILTERED (arc tally: the sixth open-coded copy; basis (b), not a read-site index).',
  },
  'src/server/services/blocks/offsite-listing.service.ts': {
    kind: 'filtered',
    why: 'listMySubmissions — raw DISTINCT ON, the off-site my-submissions page. Was UNFILTERED (arc tally: the seventh open-coded copy; basis (b), not a read-site index).',
  },
  'src/server/services/blocks/app-listing-rating-rederive.service.ts': {
    kind: 'rating-review',
    why: 'readReviewedRating — the floor a moderator re-rating an image may not lower a listing past.',
  },
  'src/server/services/blocks/app-listing-moderator-edit.ts': {
    kind: 'moderator-edit',
    why: 'assertModeratorMayUseShadow — the revision fingerprint on the moderator’s latest moderator-edit event.',
  },
  'src/server/services/blocks/offsite-moderation.service.ts': {
    kind: 'full-timeline',
    why: 'queryModerationEvents — the paginated per-listing audit history (owner- and mod-scoped). Reads every action ON PURPOSE.',
  },
  'src/server/services/apps/doc-store-moderation.service.ts': {
    kind: 'storage-doc-log',
    why: 'listAppStorageModActions — the per-app App Storage moderation log ("Moderate this app"): who hid, unhid, dismissed or deleted which shared document.',
  },
  'src/server/services/blocks/connect-offline-listing.ts': {
    kind: 'ever-live',
    why: 'listingEverLive — one ever-live signal for the purge refusal of a connect listing (a purged ever-live listing would hand its app offline access back). Reads any action ON PURPOSE.',
  },
};

function scan() {
  const found: Record<string, number[]> = {};
  const stripped: Record<string, string[]> = {};
  for (const rel of globSync('src/**/*.{ts,tsx}', { cwd: REPO_ROOT })) {
    const file = rel.replace(/\\/g, '/');
    if (file.includes('/__tests__/') || /\.test\.tsx?$/.test(file)) continue;
    const abs = path.join(REPO_ROOT, rel);
    if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    const src = readFileSync(abs, 'utf8');
    const s = stripComments(src);
    const lines = readLines(s);
    if (lines.length) {
      found[file] = lines;
      stripped[file] = s.split('\n');
    }
  }
  return { found, stripped };
}

describe('AppListingModerationEvent read ledger', () => {
  const { found, stripped } = scan();

  it('POSITIVE CONTROL: the scanner actually finds reads (a zero here would pass everything)', () => {
    // A detector wired to nothing reports a clean repo. This is the number that must move.
    expect(Object.keys(found).length).toBeGreaterThanOrEqual(5);
    expect(Object.values(found).flat().length).toBeGreaterThanOrEqual(5);
  });

  it('🔴 the set of readers is EXACTLY the ledger — fails when it grows AND when it shrinks', () => {
    expect(Object.keys(found).sort()).toEqual(Object.keys(LEDGER).sort());
  });

  it.each(
    Object.entries(LEDGER)
      .filter(([, v]) => v.kind === 'filtered')
      .map(([f]) => f)
  )('🔴 %s restricts to the SHARED constant at every read', (file) => {
    const lines = found[file] ?? [];
    expect(lines.length).toBeGreaterThan(0);
    const unfiltered = lines.filter((l) => !readIsFiltered(stripped[file], l));
    expect(unfiltered).toEqual([]);
  });

  it('the moderator-edit reader restricts to `moderator-edit` events, not to the status set', () => {
    const file = 'src/server/services/blocks/app-listing-moderator-edit.ts';
    const lines = found[file] ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      const window = stripped[file].slice(Math.max(0, l - 3), l - 1 + WINDOW).join('\n');
      expect(window).toContain('MODERATOR_EDIT_ACTION');
      expect(readIsFiltered(stripped[file], l)).toBe(false);
    }
  });

  it('the rating-review reader restricts to `rating-change` events, not to the status set', () => {
    const file = 'src/server/services/blocks/app-listing-rating-rederive.service.ts';
    const lines = found[file] ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      const window = stripped[file].slice(Math.max(0, l - 3), l - 1 + WINDOW).join('\n');
      expect(window).toContain('RATING_CHANGE_ACTION');
      expect(readIsFiltered(stripped[file], l)).toBe(false);
    }
  });

  /**
   * 🔴 READ WHAT THIS ASSERTS, NOT WHAT IT SOUNDS LIKE. `readIsFiltered` is a NAME-PROXIMITY
   * check: it asks only whether the string `LISTING_STATUS_CHANGING_MODERATION_ACTIONS`
   * appears in the window around the read, on a non-comment line. So this test pins exactly
   * one thing — the deliberate exception is not quietly routed through the SHARED constant
   * like its four filtered siblings. That is the mutation the ledger exists to catch here
   * (round-2 `L6`), and it is all this test can see.
   *
   * 🔴 IT IS THEREFORE **NOT** THE GUARD AGAINST THE NAMED REGRESSION. A `where` clause
   * typed out by hand — `action: { in: ['delist', 'relist', …] }` — never mentions the
   * constant, so `readIsFiltered` stays false and this assertion stays GREEN while the audit
   * history silently stops showing the owner the moderator's `message-owner`. Measured on
   * this tip: that exact hand-typed filter survives the whole battery, this test included.
   *
   * WHAT ACTUALLY PREVENTS IT is a pair of PRE-EXISTING behavioural pins this PR neither
   * adds nor changes, both in `offsite-moderation.service.mod-actions.test.ts`: the
   * `listModerationEvents` (mod-scoped) and `listMyListingModerationEvents` (owner-scoped)
   * cases each assert the WHOLE `where` — `expect(args.where).toEqual({ appListingId })` —
   * and both callers funnel into this same `queryModerationEvents` read. Any added filter,
   * spelled any way, fails both. Measured on this tip: the hand-typed filter above leaves
   * this file's 12 tests green and turns exactly those two red. Cite them, not this test,
   * when someone asks what stops the tightening.
   *
   * POSSIBLE FOLLOW-UP (a code change, deliberately not made in a comments-only pass):
   * strengthen this to assert the ABSENCE of any `action` filter in the window — a
   * `/\baction\s*:\s*\{/` probe — so the structural guard covers the hand-typed shape too
   * and stops depending on a sibling file for the property its title implies.
   */
  it('the storage-doc-log reader restricts to the document-store actions, not to the status set', () => {
    const file = 'src/server/services/apps/doc-store-moderation.service.ts';
    const lines = found[file] ?? [];
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      const window = stripped[file].slice(Math.max(0, l - 3), l - 1 + WINDOW).join('\n');
      expect(window).toContain('DOC_STORE_AUDIT_ACTIONS');
      expect(readIsFiltered(stripped[file], l)).toBe(false);
    }
  });

  it('the ever-live reader is deliberately NOT filtered to the status set', () => {
    const file = 'src/server/services/blocks/connect-offline-listing.ts';
    const lines = found[file] ?? [];
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => !readIsFiltered(stripped[file], l))).toBe(true);
  });

  it('the full-timeline reader is deliberately NOT filtered — stated, not assumed', () => {
    const file = 'src/server/services/blocks/offsite-moderation.service.ts';
    const lines = found[file] ?? [];
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => !readIsFiltered(stripped[file], l))).toBe(true);
  });
});

/**
 * NEGATIVE CONTROLS on the detector itself. Until each of these has been watched to work,
 * the ledger above is a claim about the instrument, not about the repo.
 */
describe('the detector can go red', () => {
  it('finds a planted Prisma read', () => {
    expect(readLines('await dbRead.appListingModerationEvent.findMany({ where: {} });')).toEqual([
      1,
    ]);
  });

  it('finds a planted raw-SQL read', () => {
    expect(readLines('SELECT action\nFROM app_listing_moderation_events\nWHERE x')).toEqual([2]);
  });

  it('🔴 a mention in a COMMENT does not count as a filter', () => {
    const src = stripComments(
      [
        '// filtered to LISTING_STATUS_CHANGING_MODERATION_ACTIONS, honest',
        '/* also LISTING_STATUS_CHANGING_MODERATION_ACTIONS */',
        'await dbRead.appListingModerationEvent.findMany({ where: { appListingId } });',
      ].join('\n')
    ).split('\n');
    // The read is on the LAST line; both mentions are above it and both are comments.
    expect(readIsFiltered(src, 3)).toBe(false);
  });

  it('a real filter near the read DOES count', () => {
    const src = stripComments(
      [
        'await dbRead.appListingModerationEvent.findMany({',
        '  where: { action: { in: [...LISTING_STATUS_CHANGING_MODERATION_ACTIONS] } },',
        '});',
      ].join('\n')
    ).split('\n');
    expect(readIsFiltered(src, 1)).toBe(true);
  });

  it('the constant it names is the real exported one, not a string that merely looks like it', () => {
    expect(LISTING_STATUS_CHANGING_MODERATION_ACTIONS.length).toBeGreaterThan(0);
  });
});

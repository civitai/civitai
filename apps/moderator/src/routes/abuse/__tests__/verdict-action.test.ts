import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { APP, RUN_PAGE_DIR, pageSurface, read, sveltesIn } from './page-sources';

/**
 * The run page's form action — the board's FIRST write.
 *
 * 🔴 The service's own behaviour (which rows move) is asserted against a real Postgres in
 * `lib/server/__tests__/abuse-detection.verdict.test.ts`. This file asserts the OTHER half: what the
 * route hands the service, and what it refuses before reaching it. They are different claims — a
 * perfectly scoped service called with the wrong run id is still the wrong write.
 */

const { getAbuseRun, getAbuseFindings, getAbuseVerdictSummary, recordAbuseVerdict } = vi.hoisted(
  () => ({
    getAbuseRun: vi.fn(),
    getAbuseFindings: vi.fn(),
    getAbuseVerdictSummary: vi.fn(),
    recordAbuseVerdict: vi.fn(),
  })
);

vi.mock('$lib/server/abuse-detection.service', () => ({
  getAbuseRun,
  getAbuseFindings,
  getAbuseVerdictSummary,
  recordAbuseVerdict,
}));
// Required for the same reason `load-status.test.ts` documents: the route's import graph reaches
// `$lib/server/db`, which demands a connection string at module scope that the config withholds.
vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));
vi.mock('$app/server', () => ({ getRequestEvent: () => ({ locals: {} }) }));

const mod = await import('../[runId]/+page.server');
const { load, actions } = mod;

type ActionResult = { status?: number; data?: { error?: string }; success?: boolean } & Record<
  string,
  unknown
>;

/** The action, driven with a form body and a signed-in moderator. */
const post = (
  fields: Record<string, string>,
  opts: { runId?: string; user?: { id: number; username?: string } } = {}
): Promise<ActionResult> => {
  const body = new URLSearchParams(fields);
  return (
    actions as unknown as Record<
      string,
      (e: {
        request: Request;
        params: { runId: string };
        locals: { user: { id: number; username?: string } };
      }) => Promise<ActionResult>
    >
  ).verdict({
    request: new Request('https://moderator.example/abuse/4', { method: 'POST', body }),
    params: { runId: opts.runId ?? '4' },
    locals: { user: opts.user ?? { id: 77, username: 'mod-a' } },
  });
};

beforeEach(() => {
  for (const m of [getAbuseRun, getAbuseFindings, getAbuseVerdictSummary, recordAbuseVerdict])
    m.mockReset();
  recordAbuseVerdict.mockResolvedValue({ updated: 1, groupKey: null });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the verdict action records a ruling', () => {
  it('passes the run from the URL, the finding and verdict from the form, and the moderator', async () => {
    const out = await post({ findingId: '91', verdict: 'tp' }, { runId: '4' });

    // 🔴 The run id comes from the ROUTE, never from the form — it is the authorisation boundary of
    // the write, and a form field is attacker-supplied. An assertion on the whole argument object,
    // so a fifth key appearing (or `runId` quietly sourced from the body) fails here.
    expect(recordAbuseVerdict).toHaveBeenCalledWith({
      runId: 4,
      findingId: 91,
      verdict: 'tp',
      // 🔴 THE ID, NOT `mod-a`. The default fixture user is `{ id: 77, username: 'mod-a' }`, so
      // this assertion is what separates the two: an audit field storing a renameable handle
      // would read `mod-a` here.
      verdictBy: '77',
    });
    expect(out).toMatchObject({ success: true, findingId: 91, verdict: 'tp' });
  });

  it('🔴 IGNORES a runId smuggled into the form body', async () => {
    // Red before this case existed, and the mutant is one line: preferring `form.get('runId')` to
    // the route param left the whole suite green, because no test had ever POSTED a runId. The route
    // param is the authorisation boundary — a moderator reached run 4 by being allowed to open its
    // page; a body field is chosen by whoever submits it.
    await post({ findingId: '91', verdict: 'tp', runId: '9' }, { runId: '4' });
    expect(recordAbuseVerdict).toHaveBeenCalledWith(expect.objectContaining({ runId: 4 }));
  });

  it.each([
    ['tp', 'tp'],
    ['fp', 'fp'],
    ['skip', 'skip'],
  ])('accepts %s', async (input, expected) => {
    await post({ findingId: '91', verdict: input });
    expect(recordAbuseVerdict).toHaveBeenCalledWith(expect.objectContaining({ verdict: expected }));
  });

  it('🔴 records the moderator’s ID, never their username — a username is renameable', async () => {
    // The comment at this line used to say the audit field "has to still identify someone after a
    // rename" while the code stored `locals.user.username`, which is exactly the value a rename
    // moves: the record would go on naming a handle that now belongs to nobody, or to someone else.
    //
    // 🔴 THE FIXTURE'S TWO VALUES ARE DELIBERATELY DISTINGUISHABLE, and pairwise distinct from the
    // other ids in this file. A user whose username happened to equal their id could not see this
    // regression at all.
    await post({ findingId: '91', verdict: 'fp' }, { user: { id: 77, username: 'renamed-later' } });
    expect(recordAbuseVerdict).toHaveBeenCalledWith(expect.objectContaining({ verdictBy: '77' }));
  });

  it('still identifies the moderator when they have no username at all', async () => {
    await post({ findingId: '91', verdict: 'fp' }, { user: { id: 77 } });
    expect(recordAbuseVerdict).toHaveBeenCalledWith(expect.objectContaining({ verdictBy: '77' }));
  });

  it('reports the group a ruling covered, so the page can say how many rows moved', async () => {
    recordAbuseVerdict.mockResolvedValue({ updated: 11, groupKey: 'domain:ring.test' });
    await expect(post({ findingId: '91', verdict: 'tp' })).resolves.toMatchObject({
      success: true,
      updated: 11,
      groupKey: 'domain:ring.test',
    });
  });
});

describe('the verdict action refuses bad input BEFORE it reaches the database', () => {
  it.each([
    ['an invented verdict', 'maybe'],
    ['a capitalised one', 'TP'],
    ['one with a trailing space', 'fp '],
    ['an empty verdict', ''],
  ])('refuses %s with a 400 and never calls the service', async (_label, verdict) => {
    // Unchecked, Postgres refuses it at the CHECK constraint and the moderator's click becomes a
    // 500 — for an input this route could name precisely.
    const out = await post({ findingId: '91', verdict });
    expect(out.status).toBe(400);
    expect(out.data?.error).toMatch(/tp, fp or skip/);
    expect(recordAbuseVerdict).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing finding id', {}],
    ['a non-numeric finding id', { findingId: 'abc' }],
    ['a zero finding id', { findingId: '0' }],
    ['a negative finding id', { findingId: '-3' }],
    ['an id beyond a safe integer', { findingId: '1e999' }],
  ])('refuses %s', async (_label, fields) => {
    const out = await post({ verdict: 'tp', ...(fields as Record<string, string>) });
    expect(out.status).toBe(400);
    expect(recordAbuseVerdict).not.toHaveBeenCalled();
  });

  it('refuses a run id the route could never have served', async () => {
    const out = await post({ findingId: '91', verdict: 'tp' }, { runId: 'nonsense' });
    expect(out.status).toBe(400);
    expect(recordAbuseVerdict).not.toHaveBeenCalled();
  });
});

describe('the verdict action never reports an unrecorded ruling as recorded', () => {
  it('turns zero rows into a 404 telling the moderator to reload', async () => {
    // Zero rows means the finding is not on this run — a stale page, or a post aimed elsewhere.
    // Reporting it as success leaves a moderator believing a row was graded that was not.
    recordAbuseVerdict.mockResolvedValue({ updated: 0, groupKey: null });
    const out = await post({ findingId: '91', verdict: 'tp' });
    expect(out.status).toBe(404);
    expect(out.data?.error).toMatch(/not part of this run/);
  });

  it('surfaces the missing-DDL message verbatim rather than as a generic outage', async () => {
    // The overwhelmingly likely cause on a fresh deploy, and otherwise indistinguishable from a
    // database being down. The message names the file to run. It also names the missing COLUMN now,
    // which is why this fixture is spelled the way the service spells it: the route's own gate is
    // `message.includes('schema.sql')`, so the varying half must not be what it keys on.
    recordAbuseVerdict.mockRejectedValue(
      new Error(
        'abuse_detection_finding has no verdict column — apply ' +
          'apps/moderator/abuse-detection/schema.sql to MODERATOR_DATABASE_URL as the application role'
      )
    );
    const out = await post({ findingId: '91', verdict: 'tp' });
    expect(out.status).toBe(503);
    expect(out.data?.error).toMatch(/schema\.sql/);
  });

  it('reports any other database failure as a refusal, not a success', async () => {
    recordAbuseVerdict.mockRejectedValue(Object.assign(new Error('boom'), { code: '57P01' }));
    const out = await post({ findingId: '91', verdict: 'tp' });
    expect(out.status).toBe(503);
    expect(out.data?.error).toMatch(/NOT recorded/);
  });
});

describe('the run page load carries the verdict state', () => {
  const run = { id: 4, detector: 'bot-account-detection', findingCount: 2 };
  const runLoad = (runId = '4') =>
    (load as unknown as (e: { params: { runId: string } }) => Promise<Record<string, unknown>>)({
      params: { runId },
    });

  beforeEach(() => {
    getAbuseRun.mockResolvedValue(run);
    getAbuseFindings.mockResolvedValue({ findings: [], truncated: false });
  });

  it('passes the ruled/unruled counts through', async () => {
    getAbuseVerdictSummary.mockResolvedValue({ ruled: 3, unruled: 9 });
    await expect(runLoad()).resolves.toMatchObject({ verdicts: { ruled: 3, unruled: 9 } });
    expect(getAbuseVerdictSummary).toHaveBeenCalledWith(4);
  });

  it('🔴 passes NULL through — the page must be able to tell "cannot rule" from "nothing ruled"', async () => {
    // Zero is "everything here has been ruled on". Null is "this deployment has no verdict columns".
    // Collapsing them would render the controls on a board where every click 503s.
    getAbuseVerdictSummary.mockResolvedValue(null);
    await expect(runLoad()).resolves.toMatchObject({ verdicts: null });
  });

  it('still 404s a run that does not exist', async () => {
    getAbuseRun.mockResolvedValue(null);
    await expect(runLoad()).rejects.toMatchObject({ status: 404 });
  });
});

/**
 * 🔴 SOURCE-LEVEL, AND DELIBERATELY SO. These pin properties no executed test in this app can see,
 * because the pages are unrendered and the framework's own middleware is not in the call graph here.
 */
/**
 * 🔴 THE WHOLE RUN-PAGE DIRECTORY, not `+page.svelte`. Each assertion below is about what the run
 * page renders; the verdict form and the button loop now live in a sibling component, and pinning
 * them to one filename is what would have turned four of these green-over-nothing. `pageSurface`
 * refuses an empty read rather than returning one — see `page-sources.ts`.
 */
const RUN_PAGE = () => pageSurface(RUN_PAGE_DIR);

describe('the page is wired to the rule it is tested on', () => {
  it('renders the grouping from `$lib/abuse-decisions`, not a second copy of it', () => {
    // 🔴 THE SEAM. `abuse-decisions.test.ts` proves the rule; this proves the page uses THAT rule.
    // A `$derived` re-implementing it in the component would leave both files green while the screen
    // grouped findings some other way — and this app has no render harness to catch it.
    const src = RUN_PAGE();
    expect(src).toMatch(/from '\$lib\/abuse-decisions'/);
    expect(src).toMatch(/groupFindings\(data\.findings\)/);
    expect(src).toMatch(/storedVerdict\(/);
  });

  it('offers exactly the shared verdict tuple — not a hand-written list of buttons', () => {
    const src = RUN_PAGE();
    expect(src).toMatch(/from '\$lib\/abuse-verdicts'/);
    expect(src).toMatch(/\{#each ABUSE_VERDICTS as/);
  });

  it('withholds the controls where a ruling cannot be stored', () => {
    // A button that always errors teaches a moderator the board is broken, when the board is fine
    // and a one-line DDL has not been run.
    //
    // 🔴 BOTH HALVES OF THE SEAM. The page derives the capability from `data.verdicts`, and the
    // component that owns the buttons gates them on it. Either half on its own is satisfiable while
    // the buttons render unconditionally — and asserting the gate WITHIN the file that holds the
    // buttons is what stops the two being matched across a directory that happens to contain both.
    expect(RUN_PAGE()).toMatch(/canRule=\{data\.verdicts !== null\}/);
    // Sources that post a verdict — `ExclusionControl` renders a button too, for a different action.
    const withButtons = sveltesIn(RUN_PAGE_DIR).filter(
      (s) => s.src.includes('<button') && s.src.includes('?/verdict')
    );
    expect(
      withButtons.map((s) => s.name),
      'exactly one source should render the verdict buttons'
    ).toHaveLength(1);
    expect(withButtons[0].src).toMatch(/\{#if canRule\}[\s\S]*<button/);
  });

  it('posts to the action this file tests', () => {
    expect(RUN_PAGE()).toMatch(/method="POST" action="\?\/verdict"/);
  });
});

describe('CSRF is the framework’s, and stays on', () => {
  it('svelte.config.js does not disable the origin check', () => {
    // 🔴 SvelteKit refuses a cross-origin form POST at `csrf.checkOrigin`, which is ON by default —
    // the same protection the other thirty form actions in this app rely on, and the reason this
    // route hand-rolls no token of its own. Turning it off for any reason would silently open ALL of
    // them, this one included, which is why the assertion is on the config rather than on this route.
    const config = readFileSync(join(APP, '../svelte.config.js'), 'utf8');
    expect(config).not.toMatch(/checkOrigin\s*:\s*false/);
    expect(config).not.toMatch(/csrf\s*:\s*false/);
  });
});

/**
 * 🔴 NO EXECUTION PATH FROM A PRODUCER-SUPPLIED VALUE TO AN ACCOUNT ACTION.
 *
 * Everything the detectors send — `reason`, `action`, and now `group_key` — is text written by an
 * automated agent and rendered to a moderator. It is an INPUT TO A HUMAN DECISION and nothing else:
 * no value arriving on this board may reach a mute, a ban or a restriction. The board grants nothing,
 * and adding a write to it (this change adds the first one) is exactly the moment that could stop
 * being true by accident.
 *
 * An asserted LEDGER of the imports, not a search for a forbidden word: a word list is walkable by
 * spelling the hazard differently, while a new spelling is still a new member of a set. Modelled on
 * `<civitai>/src/server/services/bot-account-detection/__tests__/no-write-surface.test.ts`, which
 * makes the same claim about the producer end of this pipe.
 */
describe('the board executes nothing', () => {
  const SURFACES = [
    'routes/abuse/+page.server.ts',
    'routes/abuse/[runId]/+page.server.ts',
    'lib/server/abuse-detection.service.ts',
    'lib/abuse-decisions.ts',
    'lib/abuse-verdicts.ts',
    // The board's text, as plain functions. It renders producer-supplied values into sentences, so
    // it is exactly the kind of module this ledger is for — added when it was created rather than
    // left outside the set because it "only formats".
    'routes/abuse/[runId]/finding-presentation.ts',
    'lib/server/reaction-exclusion.ts',
    'lib/server/main-app-post.ts',
  ];

  const importsOf = (src: string) =>
    [...src.matchAll(/(?<![.\w$])(?:from|import|require)\s*\(?\s*['"]([^'"\n]+)['"]/g)].map(
      (m) => m[1]
    );

  it('reads the files it claims to — positive control', () => {
    // Every assertion below is a claim about a set of files. If the read returned nothing, all of
    // them are vacuously true and this block reports success while checking nothing.
    for (const s of SURFACES) expect(read(s).length, `${s} is empty`).toBeGreaterThan(200);
    // And the scanner can see an import at all, on a source that definitely has one.
    expect(importsOf(read('lib/server/abuse-detection.service.ts')).length).toBeGreaterThan(0);
  });

  it('the scanner can see a planted account-action import — negative control', () => {
    // Proves the ledger can go red before its silence is believed, using the exact text a real
    // regression would carry.
    const planted = `import { applyPendingReviewMute } from '$lib/server/user-restriction.service';`;
    expect(importsOf(planted)).toEqual(['$lib/server/user-restriction.service']);
  });

  it('imports nothing that can act on an account', () => {
    const all = new Set(SURFACES.flatMap((s) => importsOf(read(s))));
    expect([...all].sort()).toEqual([
      // The grouping rule, for the finding type the board's text is written against. A client
      // module whose only import is the verdict tuple below — it reaches no service.
      // `main-app-post.ts`: the request in scope (for a session-authed post) and the webhook token.
      '$app/server',
      '$env/dynamic/private',
      '$lib/abuse-decisions',
      '$lib/abuse-verdicts',
      // Number formatting, and nothing else: `format.ts` imports nothing at all.
      '$lib/format',
      // The shared classifier for WHY a moderator-database read failed — a pure function over an
      // error, no imports.
      '$lib/moderator-db-status',
      // The `ExclusionOutcome` type, from a module with no imports.
      '$lib/reaction-exclusion',
      '$lib/server/abuse-detection.service',
      // The page grant, re-checked by `undoExclusion`.
      '$lib/server/access',
      '$lib/server/query',
      // 🔴 THE BOARD'S ONE ACCOUNT WRITE, AND IT ONLY EVER LIFTS. Lifting a reaction-abuse
      // exclusion restores an account's reactions to ranking; it is not a mute, ban or restriction.
      // It runs only on a moderator's `fp` click or "Undo exclusion", on an account the main app
      // says is excluded now, and never on anything a producer sends.
      '$lib/server/reaction-exclusion',
      './$types',
      './abuse-detection-tables',
      './abuse-verdicts',
      // `main-app-post.ts`'s URL, Host-carrying fetch (above) and error reader (below).
      './civitai-url',
      // The shared `Decision` shape and `collapseRulings`, which `abuse-decisions.ts` now builds on
      // — a pure module with no imports at all.
      './decisions',
      './main-app-fetch',
      // The JSON poster, and nothing else — NOT `user-actions.service`, which holds ban, mute and
      // content removal (see 'never imports the account-action service' below). It posts to the
      // path its caller names; its only caller here is `reaction-exclusion.ts`, whose two paths are
      // the exclusion `list` and `unexclude`.
      './main-app-post',
      './moderator-db',
      './rest-error-reason',
      '@civitai/moderation',
      // A TYPE, and only a type: `BadgeVariant` is `VariantProps<typeof badgeVariants>['variant']`,
      // so `finding-presentation.ts` names the Badge variants the board may ask for instead of
      // hand-copying that union. `import type` is erased before anything runs, and the package it
      // comes from is presentation primitives — no client, no session, no service, nothing that
      // could reach an account. Added deliberately, which is what a ledger that fails on GROWTH is
      // for; a VALUE import from this package would be a different question and is not this.
      '@civitai/ui/components/ui/badge/index.js',
      '@sveltejs/kit',
      // The query builder itself, for the raw `pg_attribute` capability probe in
      // `recordAbuseRun` and for the two transaction types it is written against. A SQL compiler
      // reaches no account surface: it has no client, no session and no knowledge of this app's
      // services — the connection it runs on is still the one `./moderator-db` hands out, which is
      // already in this ledger and is scoped to the moderator database. Added deliberately, which is
      // what a ledger that fails on GROWTH is for.
      'kysely',
      'zod',
    ]);
  });

  it('never imports the account-action service', () => {
    // 🔴 \`user-actions.service\` holds ban, mute and content removal. The exclusion lift reaches the
    // main app through \`main-app-post\` precisely so the board need not import it.
    const importsService = (src: string) =>
      importsOf(src).some((m) => /(^|\/)user-actions\.service$/.test(m));
    // Negative control: the check sees the import a regression would add.
    expect(importsService(`import { banUser } from './user-actions.service';`)).toBe(true);
    for (const s of SURFACES) expect(importsService(read(s)), `${s} imports it`).toBe(false);
  });

  it('names no account-action surface, on any of those files', () => {
    // Redundant with the ledger by construction, and kept because its failure message names the
    // hazard rather than showing a set diff. It is a word list and is not what holds the property.
    for (const s of SURFACES) {
      const src = read(s);
      for (const forbidden of [
        'userRestriction',
        'applyPendingReviewMute',
        'bulkBan',
        'banUser',
        'setBanned',
        'setMuted',
        'muted',
        'proposed_action',
      ])
        expect(src.includes(forbidden), `${s} names ${forbidden}`).toBe(false);
    }
  });
});

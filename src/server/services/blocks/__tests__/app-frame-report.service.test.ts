import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as FliptClient from '~/server/flipt/client';
import type { SessionUser } from '~/types/session';

/**
 * The app chrome's Report item, server half: `reportListingFromFrame` through the REAL target
 * core (`resolveAppTargetListing` → `resolveListingAccess` on the canonical db mock) and the REAL
 * `reportListing` write. Only the Flipt client is stubbed, so the REAL
 * `isAppBlocksChromeReportEnabled` and the REAL store scope (`app-listings` → full,
 * `app-listings-public-external` alone → off-site only) read their own keys.
 *
 * Fixture ids and user ids are pairwise distinct, and no fixture id equals the value an assertion
 * names except the one row that should be reported.
 */

const mocks = vi.hoisted(() => ({
  isFlipt: vi.fn(),
  /** The Flipt keys that evaluate `true`. */
  flagsOn: new Set<string>(),
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: mocks.isFlipt,
}));

const { reportListingFromFrame } = await import('../app-frame-report.service');
const { OFFSITE_REPORT_DETAILS_MAX } = await import(
  '~/server/schema/blocks/offsite-moderation.schema'
);
const { OffsiteModerationError, REPORT_UNAVAILABLE_MESSAGE } = await import(
  '../offsite-moderation.service'
);

const REPORTER = 1101;
const OWNER = 2202;

const PARENT = 'apl_frame_parent';
const SHADOW = 'apl_frame_shadow';

const ACCESS: Record<string, unknown> = {
  [PARENT]: {
    id: PARENT,
    userId: OWNER,
    slug: 'pixel-forge',
    kind: 'onsite',
    appBlockId: 'ab_frame_parent',
    revisionOfId: null,
    appBlock: { app: { userId: OWNER } },
    revisionOf: null,
  },
  [SHADOW]: {
    id: SHADOW,
    userId: OWNER,
    slug: 'rev-01hframe',
    kind: 'onsite',
    appBlockId: null,
    revisionOfId: PARENT,
    appBlock: null,
    revisionOf: {
      id: PARENT,
      slug: 'pixel-forge',
      userId: OWNER,
      kind: 'onsite',
      appBlockId: 'ab_frame_parent',
      appBlock: { app: { userId: OWNER } },
    },
  },
};

const STATUS: Record<string, { status: string; name: string }> = {
  [PARENT]: { status: 'approved', name: 'Pixel Forge' },
  // A shadow is never approved: reporting it instead of its seat is refused by `reportListing`.
  [SHADOW]: { status: 'draft', name: 'Pixel Forge (draft)' },
};

const SLUGS: Record<string, { id: string; revisionOfId: string | null }> = {
  'pixel-forge': { id: PARENT, revisionOfId: null },
  'rev-01hframe': { id: SHADOW, revisionOfId: PARENT },
};

let BLOCK_LISTING: Record<string, string>;

function installDb() {
  const findUnique = async (args: {
    where: Record<string, string>;
    select: Record<string, unknown>;
  }) => {
    if (args.where.appBlockId !== undefined) {
      const id = BLOCK_LISTING[args.where.appBlockId];
      return id ? { id } : null;
    }
    if (args.select.revisionOf) return ACCESS[args.where.id] ?? null;
    const row = STATUS[args.where.id];
    return row ? { id: args.where.id, ...row, appBlock: null } : null;
  };
  const findFirst = async (args: { where: { slug: string; revisionOfId?: null } }) => {
    const row = SLUGS[args.where.slug];
    if (!row) return null;
    if ('revisionOfId' in args.where && row.revisionOfId !== args.where.revisionOfId) return null;
    return { id: row.id };
  };
  for (const db of [dbMock.dbRead, dbMock.dbWrite]) {
    db.appListing.findUnique.mockImplementation(findUnique as never);
    db.appListing.findFirst.mockImplementation(findFirst as never);
  }
  dbMock.dbWrite.appListingReport.create.mockClear();
  dbMock.dbWrite.appListingReport.create.mockImplementation(
    (async (a: { data: unknown }) => a.data) as never
  );
}

const user = (extra: Partial<SessionUser> = {}) =>
  ({
    id: REPORTER,
    username: 'reporter',
    isModerator: false,
    muted: false,
    ...extra,
  } as SessionUser);

const created = () =>
  dbMock.dbWrite.appListingReport.create.mock.calls.map(
    (call) => (call[0] as { data: Record<string, unknown> }).data
  );

/** What the caller gets back: code and message only, so two refusals compare whole. */
async function refusal(promise: Promise<unknown>) {
  const err = await promise.then(
    () => {
      throw new Error('expected the report to be refused');
    },
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(OffsiteModerationError);
  const { code, message } = err as InstanceType<typeof OffsiteModerationError>;
  return { code, message };
}

const NOT_REPORTABLE = { code: 'NOT_REPORTABLE', message: REPORT_UNAVAILABLE_MESSAGE };

beforeEach(() => {
  vi.clearAllMocks();
  BLOCK_LISTING = { ab_frame_parent: PARENT };
  installDb();
  mocks.flagsOn = new Set(['app-blocks-chrome-report', 'app-listings']);
  mocks.isFlipt.mockImplementation(async (flag: string) => mocks.flagsOn.has(flag));
});

describe('reportListingFromFrame', () => {
  it('files the report on the seat listing, with the route as the final details line', async () => {
    await reportListingFromFrame({
      user: user(),
      input: {
        target: { slug: 'pixel-forge' },
        reason: 'broken',
        details: 'The export button does nothing.\nApp route: /forged',
        appRoute: '/gallery/42',
      },
    });
    expect(created()).toEqual([
      expect.objectContaining({
        appListingId: PARENT,
        reporterUserId: REPORTER,
        reason: 'broken',
        status: 'pending',
        // The reporter's own `App route:` line is gone; the host's is last.
        details: 'The export button does nothing.\nApp route: /gallery/42',
      }),
    ]);
  });

  // Mutation: append the route line without cutting the reporter's text — a full-length report
  // plus a full-length route would then pass the details bound the schema enforces.
  it('keeps the composed details within the bound, cutting the reporter text, not the route', async () => {
    const longRoute = `/${'g'.repeat(199)}`;
    await reportListingFromFrame({
      user: user(),
      input: {
        target: { slug: 'pixel-forge' },
        reason: 'other',
        details: 'w'.repeat(OFFSITE_REPORT_DETAILS_MAX),
        appRoute: longRoute,
      },
    });
    const details = String(created()[0]?.details);
    expect(details.length).toBeLessThanOrEqual(OFFSITE_REPORT_DETAILS_MAX);
    expect(details.split('\n').at(-1)).toBe(`App route: ${longRoute}`);
    expect(details.startsWith('w'.repeat(1000))).toBe(true);
  });

  // Mutation: cut the reporter's text with a plain `.slice` — the cut lands between the two
  // halves of the emoji and leaves a lone high surrogate, which Postgres cannot store as text.
  it('never splits a surrogate pair when it cuts the reporter text', async () => {
    const route = '/r';
    // `App route: /r` is 13 units, so the reporter's text gets 2000 - 13 - 1 = 1986 units, and
    // the emoji's two units sit at 1985 and 1986: the cut falls between them.
    const room = OFFSITE_REPORT_DETAILS_MAX - `App route: ${route}`.length - 1;
    const text = `${'w'.repeat(room - 1)}\u{1F600}${'x'.repeat(50)}`;
    await reportListingFromFrame({
      user: user(),
      input: { target: { slug: 'pixel-forge' }, reason: 'other', details: text, appRoute: route },
    });
    const details = String(created()[0]?.details);
    expect(details).not.toMatch(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
    );
    expect(details.length).toBeLessThanOrEqual(OFFSITE_REPORT_DETAILS_MAX);
    expect(details.split('\n').at(-1)).toBe(`App route: ${route}`);
    expect(details.split('\n')[0]).toBe('w'.repeat(room - 1));
  });

  // Mutation: match route lines on the raw text — a zero-width space between the words, or
  // full-width letters, slip a forged line past the strip.
  it('drops forged route lines that hide behind zero-width or full-width characters', async () => {
    await reportListingFromFrame({
      user: user(),
      input: {
        target: { slug: 'pixel-forge' },
        reason: 'impersonation',
        details: 'Looks like a clone.\nApp\u200b route: /x\n\uff21\uff50\uff50 route: /y',
        appRoute: '/home',
      },
    });
    const lines = String(created()[0]?.details).split('\n');
    expect(lines).toEqual(['Looks like a clone.', 'App route: /home']);
  });

  it('with no host route, no forged route line survives', async () => {
    await reportListingFromFrame({
      user: user(),
      input: {
        target: { slug: 'pixel-forge' },
        reason: 'impersonation',
        details: 'Looks like a clone.\nApp\u200b route: /x',
      },
    });
    expect(created()[0]?.details).toBe('Looks like a clone.');
  });

  // Mutation: resolve with a bare `listingIdForTarget` (no shadow→seat hop) — the report then
  // targets the draft shadow, which `reportListing` refuses.
  it('an AppBlock that resolves to a shadow revision is reported on its PARENT listing', async () => {
    BLOCK_LISTING = { ab_frame_parent: SHADOW };
    await reportListingFromFrame({
      user: user(),
      input: { target: { appBlockId: 'ab_frame_parent' }, reason: 'spam' },
    });
    expect(created().map((d) => d.appListingId)).toEqual([PARENT]);
  });

  // Mutation: resolve with a bare `listingIdForTarget` (no store-scope check) — the scope-hidden
  // app is reported. The three refusals must also be indistinguishable to the caller.
  it('refuses a scope-hidden app, a shadow slug and a missing slug with the SAME error', async () => {
    const report = (slug: string) =>
      reportListingFromFrame({ user: user(), input: { target: { slug }, reason: 'spam' } });

    expect(await refusal(report('rev-01hframe'))).toEqual(NOT_REPORTABLE);
    expect(await refusal(report('no-such-app'))).toEqual(NOT_REPORTABLE);
    // Off-site only: this viewer's store scope does not admit an on-site app.
    mocks.flagsOn = new Set(['app-blocks-chrome-report', 'app-listings-public-external']);
    expect(await refusal(report('pixel-forge'))).toEqual(NOT_REPORTABLE);
    expect(created()).toEqual([]);
  });

  // Mutation: drop the `isAppBlocksChromeReportEnabled` check, or read another key. Every other
  // key stays ON here, so only the chrome-report key being read can refuse.
  it('refuses while the chrome-report flag is off, asking Flipt with the caller', async () => {
    mocks.flagsOn = new Set(['app-listings', 'app-blocks-fork', 'app-blocks-work-on-app']);
    const caller = user();
    const err = await refusal(
      reportListingFromFrame({
        user: caller,
        input: { target: { slug: 'pixel-forge' }, reason: 'spam' },
      })
    );
    expect(err).toEqual(NOT_REPORTABLE);
    expect(mocks.isFlipt).toHaveBeenCalledWith(
      'app-blocks-chrome-report',
      String(caller.id),
      expect.any(Object)
    );
    expect(created()).toEqual([]);
  });

  // Mutation: resolve through `resolveAppFeedbackTarget` (Feedback's muted refusal) instead of
  // the shared core. A muted user cannot write to a developer, but can still tell moderators.
  it('admits a muted reporter: Feedback refusals are not Report refusals', async () => {
    await reportListingFromFrame({
      user: user({ muted: true }),
      input: { target: { slug: 'pixel-forge' }, reason: 'inappropriate' },
    });
    expect(created().map((d) => d.appListingId)).toEqual([PARENT]);
  });
});

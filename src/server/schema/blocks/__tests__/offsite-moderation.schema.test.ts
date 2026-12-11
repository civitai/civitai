import { describe, expect, it } from 'vitest';

import {
  APP_LISTING_REPORT_REASONS,
  APP_LISTING_REPORT_STATUSES,
  OFFSITE_REPORT_DETAILS_MAX,
  listListingReportsSchema,
  reportListingSchema,
} from '~/server/schema/blocks/offsite-moderation.schema';

/**
 * W13 P3b — off-site moderation INPUT validation + the reason/status tuples.
 *
 * Pins: the reason enum, the details bound, the mod-queue limit cap (≤50), AND
 * that the schema tuples equal the migration CHECK sets (a drift would let the
 * proc write a value the DB's `app_listing_reports_*_check` CHECK rejects — 23514).
 */

describe('APP_LISTING_REPORT_REASONS — matches the migration CHECK set', () => {
  it('is exactly the 6 documented reasons, in order', () => {
    expect([...APP_LISTING_REPORT_REASONS]).toEqual([
      'impersonation',
      'phishing-malware',
      'broken',
      'inappropriate',
      'spam',
      'other',
    ]);
  });
});

describe('APP_LISTING_REPORT_STATUSES — matches the migration CHECK set', () => {
  it('is exactly pending|resolved|dismissed', () => {
    expect([...APP_LISTING_REPORT_STATUSES]).toEqual(['pending', 'resolved', 'dismissed']);
  });
});

describe('reportListingSchema', () => {
  const base = { appListingId: 'apl_01HZZ', reason: 'spam' as const };

  it('accepts a minimal valid report (no details)', () => {
    const parsed = reportListingSchema.safeParse(base);
    expect(parsed.success).toBe(true);
  });

  it('accepts every enum reason', () => {
    for (const reason of APP_LISTING_REPORT_REASONS) {
      expect(reportListingSchema.safeParse({ ...base, reason }).success).toBe(true);
    }
  });

  it('rejects a reason not in the enum', () => {
    expect(reportListingSchema.safeParse({ ...base, reason: 'nonsense' }).success).toBe(false);
  });

  it('requires a non-empty appListingId', () => {
    expect(reportListingSchema.safeParse({ ...base, appListingId: '' }).success).toBe(false);
  });

  it('accepts details up to the bound and rejects over it', () => {
    const ok = { ...base, details: 'x'.repeat(OFFSITE_REPORT_DETAILS_MAX) };
    const tooLong = { ...base, details: 'x'.repeat(OFFSITE_REPORT_DETAILS_MAX + 1) };
    expect(reportListingSchema.safeParse(ok).success).toBe(true);
    expect(reportListingSchema.safeParse(tooLong).success).toBe(false);
  });

  it('has NO reporter field — the reporter is caller-forced (mass-assignment guard)', () => {
    const parsed = reportListingSchema.parse({
      ...base,
      // A malicious extra field is stripped by zod's default object parse.
      reporterUserId: 999,
    } as unknown as { appListingId: string; reason: 'spam' });
    expect((parsed as Record<string, unknown>).reporterUserId).toBeUndefined();
  });
});

// The chrome's Report item: `{ target, appRoute? }`. Each case names the mutation it catches.
describe('reportListingSchema — a report from the app chrome', () => {
  const frame = { target: { slug: 'pixel-forge' }, reason: 'broken' as const };
  const route = (appRoute: string) => reportListingSchema.safeParse({ ...frame, appRoute });

  it('keeps a plain app route (positive control)', () => {
    const parsed = route('/gallery/42');
    expect(parsed.success && parsed.data).toEqual({ ...frame, appRoute: '/gallery/42' });
  });

  // Mutation: drop `.transform(stripAppRouteQuery)` — the safety refine then sees the `?` and
  // refuses the whole report instead of keeping the path.
  it('drops the query string and fragment, so a token in the URL is never stored', () => {
    const parsed = route('/editor/7?token=sk_live_abc#frag');
    expect(parsed.success && parsed.data).toEqual({ ...frame, appRoute: '/editor/7' });
  });

  // Mutation: drop the `//` / leading-slash / backslash terms of `isSafeAppReportRoute`.
  it.each([
    ['//evil.example/x'],
    ['/a//b'],
    ['https://evil.example/x'],
    ['javascript:alert(1)'],
    ['gallery'],
    ['/\\evil.example'],
    ['?token=only'],
  ])('refuses %s', (bad) => {
    expect(route(bad).success).toBe(false);
  });

  // Mutation: drop the lone-surrogate refine — the route then passes here and fails the write.
  it('refuses a route holding a lone surrogate', () => {
    expect(route('/\ud800').success).toBe(false);
    expect(route('/gallery/\u{1F600}').success).toBe(true);
  });

  // Mutation: drop `.max(APP_REPORT_ROUTE_MAX)` — a 201-character route is refused, not cut.
  it('accepts a 200-character route and refuses a 201-character one', () => {
    const at = `/${'r'.repeat(199)}`;
    expect(at).toHaveLength(200);
    expect(route(at).success).toBe(true);
    expect(route(`${at}s`).success).toBe(false);
  });

  it('refuses a target that names both a slug and an AppBlock id', () => {
    expect(
      reportListingSchema.safeParse({
        ...frame,
        target: { slug: 'pixel-forge', appBlockId: 'ab_9' },
      }).success
    ).toBe(false);
  });
});

describe('listListingReportsSchema', () => {
  it('accepts an empty query (defaults handled in the service)', () => {
    expect(listListingReportsSchema.safeParse({}).success).toBe(true);
  });

  it('accepts an optional status filter', () => {
    expect(listListingReportsSchema.safeParse({ status: 'pending' }).success).toBe(true);
    expect(listListingReportsSchema.safeParse({ status: 'resolved' }).success).toBe(true);
  });

  it('rejects a status not in the enum', () => {
    expect(listListingReportsSchema.safeParse({ status: 'open' }).success).toBe(false);
  });

  it('caps limit at 50', () => {
    expect(listListingReportsSchema.safeParse({ limit: 50 }).success).toBe(true);
    expect(listListingReportsSchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(listListingReportsSchema.safeParse({ limit: 0 }).success).toBe(false);
  });
});

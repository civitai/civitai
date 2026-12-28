import { describe, expect, it } from 'vitest';
import {
  autoshipDecision,
  parseAutoshipActors,
  submitAuthFromCredential,
  type AutoshipInputs,
} from '~/server/services/blocks/first-party-autoship.logic';
import type { CLEAN_REPORT } from './first-party-autoship.fixture';
import { autoshipTwin, ACTOR } from './first-party-autoship.fixture';

/**
 * The ship-or-queue rules for CivitaiOfficial upgrades. Each refused case is one field away from
 * the approved twin (`autoshipTwin()`), so a guard removed from `autoshipDecision` turns its row
 * red, and removing the rules altogether turns the twin red.
 */

type Mutate = (i: AutoshipInputs) => void;
const fs = (i: AutoshipInputs) => i.row.fileSummary as Record<string, unknown>;
const manifest = (i: AutoshipInputs) => i.row.manifest as Record<string, unknown>;
const diff = (i: AutoshipInputs) => i.row.manifestDiffSummary as Record<string, unknown>;
const report = (i: AutoshipInputs) => i.signals!.agentReview as typeof CLEAN_REPORT;

function decide(mutate?: Mutate) {
  const input = autoshipTwin();
  mutate?.(input);
  return autoshipDecision(input);
}

describe('autoshipDecision (first-party upgrades)', () => {
  it('the approved twin ships, carrying the live media split', () => {
    expect(decide()).toEqual({ ok: true, mediaSplit: 'rate-mature' });
    expect(decide((i) => (i.mediaSplit = true))).toEqual({ ok: true, mediaSplit: 'split' });
  });

  const refused: Array<[string, Mutate, RegExp]> = [
    ['a push or editor row (no bundle)', (i) => (i.row.bundleKey = ''), /not an upload/],
    ['an upload by a collaborator', (i) => (i.row.submittedByUserId = 4242), /submitter/],
    ['a row that is not pending', (i) => (i.row.status = 'approved'), /not pending/],
    ['an on-behalf row', (i) => (fs(i).onBehalf = { by: 9 }), /onBehalf/],
    ['a row staged from on-behalf', (i) => (fs(i).stagedFromOnBehalf = true), /stagedFromOnBehalf/],
    [
      'an Actions-run row',
      (i) => (fs(i).actionsRunSourceRecorded = true),
      /actionsRunSourceRecorded/,
    ],
    [
      'an actor whose act-as brake is now off or pair removed',
      (i) => (i.actAsStillAllowed = false),
      /act-as no longer allowed/,
    ],
    ['an actor whose brake read failed', (i) => (i.actAsStillAllowed = null), /brake unreadable/],
    ['a row without submitAuth', (i) => delete fs(i).submitAuth, /no recorded submit credential/],
    [
      'a personal-key upload',
      (i) => (fs(i).submitAuth = { kind: 'apiKey', impersonatedBy: null }),
      /apiKey credential/,
    ],
    [
      'an OAuth upload',
      (i) => (fs(i).submitAuth = { kind: 'oauth', impersonatedBy: null }),
      /oauth credential/,
    ],
    [
      'an OIDC upload',
      (i) => (fs(i).submitAuth = { kind: 'oidc', impersonatedBy: null }),
      /oidc credential/,
    ],
    [
      'a session by a moderator not on the actor list',
      (i) => (fs(i).submitAuth = { kind: 'session', impersonatedBy: 77 }),
      /auto-ship actor/,
    ],
    [
      'CivitaiOfficial signed in directly (no impersonation)',
      (i) => (fs(i).submitAuth = { kind: 'session', impersonatedBy: null }),
      /auto-ship actor/,
    ],
    ['a first version', (i) => (i.app = null), /first version/],
    ['an app another account owns', (i) => (i.app!.ownerUserId = 4242), /owner/],
    ['a suspended app', (i) => (i.app!.status = 'suspended'), /suspended/],
    ['a delisted app', (i) => (i.app!.status = 'delisted'), /delisted/],
    ['an app with no live version', (i) => (i.app!.highestApprovedVersion = null), /no live/],
    ['a reset clone of the live version', (i) => (fs(i).resetClone = true), /reset/],
    ['the live version re-pended', (i) => (i.row.version = '1.2.0'), /not greater/],
    ['an older version', (i) => (i.row.version = '1.1.9'), /not greater/],
    ['an unparseable version', (i) => (i.row.version = '1.3'), /not greater/],
    ['a prerelease version', (i) => (i.row.version = '1.3.0-beta'), /prerelease/],
    [
      'review repo HEAD moved after the review (tree differs from the bundle)',
      (i) => (i.reviewTreeMatchesBundle = false),
      /reviewed source differs/,
    ],
    ['a pending listing revision', (i) => (i.pendingListingRevision = true), /listing revision/],
    ['unreadable review signals', (i) => (i.signals = null), /signals unreadable/],
    ['an open hold', (i) => (i.signals!.openHoldCount = 1), /open review hold/],
    ['unreadable holds', (i) => (i.signals!.openHoldCount = null), /holds could not be read/],
    [
      'a preview that is not live',
      (i) => (i.signals!.previewState = 'preview-building'),
      /not live/,
    ],
    [
      'a build that is not verified',
      (i) => (i.signals!.buildGate = 'checking'),
      /review build not verified/,
    ],
    [
      'no enforced boot-check pass yet',
      (i) => (i.signals!.previewBootCheckUnverified = true),
      /boot check not verified/,
    ],
    [
      'a boot-check state that was not read',
      (i) => delete (i.signals as Partial<typeof i.signals>)!.previewBootCheckUnverified,
      /boot check not verified/,
    ],
    [
      'an incomplete impersonation check',
      (i) => (report(i).impersonationCheck = 'failed'),
      /impersonation check/,
    ],
    [
      'a stale impersonation check',
      (i) => (report(i).impersonationStale = true),
      /listing changed/,
    ],
    [
      'an analysis that did not complete',
      (i) => (report(i).sectionsOk = false),
      /did not complete/,
    ],
    ['a running agent review', (i) => (report(i).status = 'running'), /lane waiting/],
    ['one medium finding', (i) => (report(i).severities = ['medium']), /finding/],
    // Below the queue's flagging bar, still refused.
    ['one low finding', (i) => (report(i).severities = ['low']), /1 agent finding/],
    ['one info finding', (i) => (report(i).severities = ['info']), /1 agent finding/],
    ['a scope flag', (i) => (report(i).overBroad = 1), /scope flag/],
    [
      'a new scope',
      (i) => (manifest(i).scopes = ['user:read', 'buzz:spend']),
      /new scope.*buzz:spend/,
    ],
    ['unreadable scopes', (i) => (manifest(i).scopes = 'user:read'), /scopes unreadable/],
    ['a raised content rating', (i) => (manifest(i).contentRating = 'r'), /rating raised/],
    ['an unreadable content rating', (i) => delete manifest(i).contentRating, /rating unreadable/],
    [
      'a manifest field outside the allowlist',
      (i) => (diff(i).changed = [{ field: 'version' }, { field: 'storage' }]),
      /outside the allowlist: storage/,
    ],
    ['an added field outside the allowlist', (i) => (diff(i).added = ['settings']), /settings/],
    ['a removed field outside the allowlist', (i) => (diff(i).removed = ['iframe']), /iframe/],
    [
      'a field outside the allowlist against the live manifest',
      (i) => ((i.app!.liveManifestDiff as { added: string[] }).added = ['iframe']),
      /against the live app: .*iframe/,
    ],
    [
      'no diff against the live manifest',
      (i) => (i.app!.liveManifestDiff = null),
      /against the live app: no upgrade diff/,
    ],
    ['a registry exports change', (i) => (diff(i).registryExports = { added: ['x'] }), /registry/],
    ['a storage extensions change', (i) => (diff(i).storageExtensions = { x: 1 }), /storage ext/],
    ['no diff recorded', (i) => (i.row.manifestDiffSummary = null), /no upgrade diff/],
    ['a diff that is not an update', (i) => (diff(i).kind = 'new'), /no upgrade diff/],
    ['no on-site listing', (i) => (i.mediaSplit = 'no-listing'), /no on-site listing/],
    ['an unreadable media split', (i) => (i.mediaSplit = null), /media split unreadable/],
  ];

  it.each(refused)('🔴 %s queues', (_l, mutate, reason) => {
    const d = decide(mutate);
    expect(d.ok).toBe(false);
    expect(d.ok === false && d.reason).toMatch(reason);
  });

  it('a lower content rating and fewer scopes still ship (no growth)', () => {
    expect(
      decide((i) => {
        manifest(i).contentRating = 'g';
        manifest(i).scopes = [];
      }).ok
    ).toBe(true);
  });
});

describe('submitAuthFromCredential', () => {
  const session = { impersonatedBy: ACTOR };
  it('a browser session keeps who is impersonating', () => {
    expect(submitAuthFromCredential({ apiKeyId: undefined, subject: undefined }, session)).toEqual({
      kind: 'session',
      impersonatedBy: ACTOR,
    });
  });
  it.each([
    ['an API key', { apiKeyId: 5, subject: undefined }, {}, 'apiKey'],
    ['an OAuth token', { apiKeyId: undefined, subject: { type: 'oauth' } }, {}, 'oauth'],
    ['an OIDC exchange', { apiKeyId: undefined, subject: undefined }, { oidc: true }, 'oidc'],
    [
      'a bearer-only route',
      { apiKeyId: undefined, subject: undefined },
      { bearer: true },
      'apiKey',
    ],
  ])('🔴 %s never carries an impersonator', (_l, credential, opts, kind) => {
    expect(submitAuthFromCredential(credential as never, session, opts)).toEqual({
      kind,
      impersonatedBy: null,
    });
  });
});

describe('parseAutoshipActors (the FIRST_PARTY_AUTOSHIP_ACTORS env var)', () => {
  it.each([undefined, '', '  '])('🔴 unset or empty (%j) is nobody, so the twin queues', (raw) => {
    const { ids, error } = parseAutoshipActors(raw);
    expect({ ids, error }).toEqual({ ids: [], error: undefined });
    expect(decide((i) => (i.actors = ids))).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/actor/),
    });
  });

  it('a list of positive ids is read as given', () => {
    expect(parseAutoshipActors(` ${ACTOR}, 42 `)).toEqual({ ids: [ACTOR, 42] });
  });

  it.each(['1,x', '1,,2', '0', '-1', '1.5', '1e3', '01', '99999999999'])(
    '🔴 any bad entry (%j) makes it nobody and reports an error',
    (raw) => {
      const out = parseAutoshipActors(raw);
      expect(out.ids).toEqual([]);
      expect(out.error).toMatch(/bad entr/);
    }
  );
});

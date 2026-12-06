import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { appCollaboratorsRouter } from '../app-collaborators.router';
import { appFeedbackRouter } from '../app-feedback.router';
import { appHibernationRouter } from '../app-hibernation.router';
import { appListingsRouter } from '../app-listings.router';
import { appPlatformUpdatesRouter } from '../app-platform-updates.router';

/**
 * Every mutation on these five app routers either refuses an impersonated session or is listed
 * here as moderator-only or exempt with its reason. A new mutation fails this file until someone
 * decides which it is: an author write added without a refusal is the gap this guards against.
 *
 * REFUSED entries are read off the source, with comments stripped: the refusal must be
 * middleware or the resolver's first statement. Callers drive the refusals in
 * app-collaborators.router.impersonation.test.ts and app-owner-writes.impersonation.test.ts.
 * MOD_ONLY entries must be built on `moderatorProcedure`.
 */

type Exempt = Record<string, string>;
type Spec = {
  file: string;
  router: unknown;
  refused: string[];
  modOnly: string[];
  exempt: Exempt;
};

const SPECS: Spec[] = [
  {
    file: 'app-collaborators.router.ts',
    router: appCollaboratorsRouter,
    refused: [
      'invite',
      'remove',
      'respondToInvite',
      'leave',
      'setDisplayed',
      'initiateTransfer',
      'acceptTransfer',
      'cancelTransfer',
    ],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'app-feedback.router.ts',
    router: appFeedbackRouter,
    refused: ['setOwnerStatus', 'flagAbusive'],
    modOnly: ['modSetHidden'],
    exempt: {
      create: 'viewer write: feedback a user sends to an app, not an author write',
    },
  },
  {
    file: 'app-hibernation.router.ts',
    router: appHibernationRouter,
    refused: ['getWakeSeed', 'deleteMine'],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'app-listings.router.ts',
    router: appListingsRouter,
    refused: [
      'setIcon',
      'setCover',
      'setRedMedia',
      'addScreenshot',
      'reorderScreenshots',
      'updateScreenshotCaption',
      'removeScreenshot',
      'submitExternalListing',
      'withdrawExternalRequest',
      'updateListing',
      'updateRevisionDraft',
      'beginListingRevision',
      'submitListingRevision',
      'persistAssetImage',
      'ingestAssetFromUrl',
      'ingestAssetFromDataUri',
      'acceptDeveloperTerms',
      'setSourcePublic',
      'postReviewMessage',
      'unpublishOwnListing',
      'republishOwnListing',
      'withdrawMyCatalogSubListing',
      'setListingVisibility',
      'startFork',
      'startWork',
    ],
    modOnly: [
      'backfillAssets',
      'approveExternalRequest',
      'rejectExternalRequest',
      'delistListing',
      'retryConnectOfflineCut',
      'messageAppOwner',
      'relistListing',
      'claimListing',
      'purgeListing',
      'resolveReport',
      'dismissReport',
      'resetListingToPending',
      'resetOnsiteListingToPending',
      'moderateSubListing',
      'setListingVisibilityAsModerator',
      'setListingOfficial',
      'setReviewExclude',
    ],
    exempt: {
      reportListing: 'viewer write: a report filed against an app, not an author write',
      upsertReview: 'viewer write: a review of an app, not an author write',
      hideMyApp: "own preference: hides an app from the viewer's own launcher",
      unhideMyApp: "own preference: undoes hideMyApp on the viewer's own launcher",
      getPublishedSourceDownload: 'public ticket: mints a download link for published source',
      liftSourceTakedown: 'moderator action: refuses anyone who does not act as a moderator',
    },
  },
  {
    file: 'app-platform-updates.router.ts',
    router: appPlatformUpdatesRouter,
    refused: ['resolve'],
    modOnly: ['push', 'supersede', 'submitOnBehalf'],
    exempt: {},
  },
];

function mutationsOf(router: unknown) {
  const procedures = (
    router as { _def: { procedures: Record<string, { _def: { type: string } }> } }
  )._def.procedures;
  return Object.entries(procedures)
    .filter(([, p]) => p._def.type === 'mutation')
    .map(([name]) => name)
    .sort();
}

// Comments go first, so a refusal named in a comment (or in the next procedure's JSDoc, which
// the block split attributes to this one) does not count.
function stripComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function blocksOf(file: string) {
  const text = stripComments(
    readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n')
  );
  return (name: string) => {
    const start = text.indexOf(`\n  ${name}: `);
    expect(
      start,
      `${file}: ${name} is not a top-level procedure; a nested or spread router needs its own entry in SPECS, not an exemption`
    ).toBeGreaterThan(-1);
    const rest = text.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[A-Za-z]\w*: /);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };
}

// A refusal counts only where it runs before the procedure does anything: as middleware, or as
// the first statement of the resolver.
const REFUSES =
  /\.use\(\s*rejectImpersonation\(|\.mutation\(\s*async\s*\([^)]*\)\s*=>\s*\{\s*assertNotImpersonating\(/;
const MENTIONS_REFUSAL = /rejectImpersonation\(|assertNotImpersonating\(/;

describe.each(SPECS)('$file', ({ file, router, refused, modOnly, exempt }) => {
  const block = blocksOf(file);

  it('classifies every mutation exactly once', () => {
    const classified = [...refused, ...modOnly, ...Object.keys(exempt)];
    const twice = classified.filter((n, i) => classified.indexOf(n) !== i);
    expect(twice, 'listed in more than one class').toEqual([]);
    const mutations = mutationsOf(router);
    expect(
      mutations.filter((n) => !classified.includes(n)),
      'mutations that neither refuse impersonation nor are listed as exempt'
    ).toEqual([]);
    expect(
      classified.filter((n) => !mutations.includes(n)),
      'listed names that are not mutations on this router'
    ).toEqual([]);
  });

  it('every refused mutation carries a refusal', () => {
    expect(
      refused.filter((n) => !REFUSES.test(block(n))),
      'listed refused, but no refusal as middleware or as the first statement'
    ).toEqual([]);
  });

  it('every moderator-only mutation is built on moderatorProcedure', () => {
    const onMod = (n: string) =>
      new RegExp(String.raw`^  ${n}: moderatorProcedure\b`).test(block(n));
    expect(
      modOnly.filter((n) => !onMod(n)),
      'listed moderator-only, not'
    ).toEqual([]);
  });

  it('no exempt mutation carries a refusal', () => {
    expect(
      Object.keys(exempt).filter((n) => MENTIONS_REFUSAL.test(block(n))),
      'refuses now; move to refused'
    ).toEqual([]);
  });
});

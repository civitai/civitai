import { constants } from '~/server/common/constants';
import type { AutoshipInputs } from '~/server/services/blocks/first-party-autoship.logic';

/** An official upgrade that passes every auto-ship rule: each test changes one field of it. */
export const OFFICIAL = constants.system.officialUserId;
export const ACTOR = 1;

export const CLEAN_REPORT = {
  status: 'complete',
  severities: [] as string[],
  overBroad: 0,
  underDeclared: 0,
  inaccurate: 0,
  sectionsOk: true,
  impersonationCheck: 'complete',
  impersonationStale: false,
};

export function autoshipTwin(): AutoshipInputs {
  return {
    row: {
      status: 'pending',
      slug: 'official-app',
      version: '1.3.0',
      bundleKey: 'bundles/official-app/1.3.0.zip',
      submittedByUserId: OFFICIAL,
      manifest: { name: 'Official App', scopes: ['user:read'], contentRating: 'pg13' },
      fileSummary: { submitAuth: { kind: 'session', impersonatedBy: ACTOR } },
      manifestDiffSummary: {
        kind: 'update',
        added: [],
        removed: [],
        changed: [{ field: 'version' }, { field: 'description' }],
      },
    },
    app: {
      status: 'approved',
      ownerUserId: OFFICIAL,
      approvedScopes: ['user:read', 'images:read'],
      contentRating: 'pg13',
      highestApprovedVersion: '1.2.0',
      liveManifestDiff: {
        kind: 'update',
        added: [],
        removed: [],
        changed: [{ field: 'version' }],
      },
    },
    actors: [ACTOR],
    actAsStillAllowed: true,
    reviewTreeMatchesBundle: true,
    pendingListingRevision: false,
    signals: {
      previewState: 'preview-live',
      previewBootCheck: null,
      previewBootCheckUnverified: false,
      agentReview: { ...CLEAN_REPORT },
      openHoldCount: 0,
      buildGate: 'verified',
    },
    mediaSplit: false,
  };
}

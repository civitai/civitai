import semver from 'semver';
import { constants } from '~/server/common/constants';
import { APP_SUB_LISTING_CONTENT_RATINGS } from '~/shared/constants/app-sub-listing.constants';
import type { RequestCredential } from '~/server/auth/request-credential';
import { reviewRowLane } from '~/components/Apps/unifiedReviewRow';
import { agentReviewDisplay } from '~/shared/utils/agent-review-findings';

/**
 * Which CivitaiOfficial uploads may be approved without a moderator — the rules only.
 * `first-party-autoship.service.ts` gathers the inputs and acts. Every check fails closed: an
 * unknown or unreadable value refuses, and a refusal leaves the request in the human queue.
 */

/**
 * Moderators whose own session, acting as CivitaiOfficial, may ship an official upgrade: the
 * `FIRST_PARTY_AUTOSHIP_ACTORS` env var, comma-separated positive ints. Unset or '' is nobody, and
 * so is a list with any bad entry (`error` carries the count of bad entries), so a typo never widens it.
 */
export function parseAutoshipActors(raw: string | undefined): { ids: number[]; error?: string } {
  const parts = (raw ?? '').split(',').map((p) => p.trim());
  if (parts.length === 1 && parts[0] === '') return { ids: [] };
  const bad = parts.filter((p) => !/^[1-9]\d{0,9}$/.test(p) || !Number.isSafeInteger(Number(p)));
  if (bad.length > 0)
    return { ids: [], error: `bad entr${bad.length === 1 ? 'y' : 'ies'}: ${bad.length}` };
  return { ids: parts.map(Number) };
}

/** The credential a version was submitted with. Server-derived at submit, never from input. */
export type SubmitAuth = {
  kind: 'session' | 'apiKey' | 'oauth' | 'oidc';
  impersonatedBy: number | null;
};

export function submitAuthFromCredential(
  credential: Pick<RequestCredential, 'apiKeyId' | 'subject'>,
  session: { impersonatedBy?: number | null } | null | undefined,
  /** `bearer`: the route takes only a bearer token, so it is never a session. */
  opts: { oidc?: boolean; bearer?: boolean } = {}
): SubmitAuth {
  const kind: SubmitAuth['kind'] = opts.oidc
    ? 'oidc'
    : credential.subject?.type === 'oauth'
    ? 'oauth'
    : opts.bearer || credential.subject || credential.apiKeyId != null
    ? 'apiKey'
    : 'session';
  const by = kind === 'session' ? session?.impersonatedBy : null;
  return { kind, impersonatedBy: typeof by === 'number' && by > 0 ? by : null };
}

/**
 * Manifest fields an auto-shipped upgrade may change. Any other added, removed or changed field
 * (scopes, rating, storage, settings, page, auth, iframe, build, name, ...) sends the version to
 * a moderator, as does a field not on this list that appears later.
 */
export const AUTOSHIP_MANIFEST_FIELD_ALLOWLIST: ReadonlySet<string> = new Set([
  'version',
  'description',
  'tagline',
  'scopeJustifications',
  '$schema',
]);

export type AutoshipRow = {
  status: string;
  slug: string;
  version: string;
  bundleKey: string;
  submittedByUserId: number;
  manifest: unknown;
  fileSummary: unknown;
  /** The manifest diffed against the highest approved version's, read when deciding. */
  manifestDiffSummary: unknown;
};

export type AutoshipApp = {
  status: string;
  ownerUserId: number | null;
  approvedScopes: string[];
  contentRating: string | null;
  /** The highest valid version among the app's approved requests. */
  highestApprovedVersion: string | null;
  /** The request's manifest diffed against the live app's manifest, read when deciding. */
  liveManifestDiff: unknown;
};

export type Refusal = { ok: false; reason: string };
export type Verdict = { ok: true } | Refusal;
const refuse = (reason: string): Refusal => ({ ok: false, reason });
const OK: Verdict = { ok: true };

/** Who submitted it, how, to which app, and that it is a real upgrade. */
export function identityVerdict(
  row: AutoshipRow,
  app: AutoshipApp | null,
  actors: readonly number[]
): Verdict {
  const official = constants.system.officialUserId;
  if (row.status !== 'pending') return refuse('not pending');
  if (!row.bundleKey) return refuse('not an upload (push or editor row)');
  if (row.submittedByUserId !== official) return refuse('submitter is not the official account');
  if (!app) return refuse('first version (no live app)');
  if (app.ownerUserId !== official) return refuse('app owner is not the official account');
  if (app.status !== 'approved') return refuse(`app is ${app.status}, not live`);
  if (!app.highestApprovedVersion) return refuse('no live approved version');
  if (!semver.valid(row.version) || !semver.gt(row.version, app.highestApprovedVersion))
    return refuse('version is not greater than every approved version');
  if (semver.prerelease(row.version)) return refuse('a prerelease version');

  const fs = (row.fileSummary ?? {}) as Record<string, unknown>;
  if (fs.resetClone) return refuse('a reset re-pend of an approved version');
  for (const marker of ['onBehalf', 'stagedFromOnBehalf', 'actionsRunSourceRecorded'])
    if (fs[marker] != null) return refuse(`submitted with ${marker}`);
  const auth = fs.submitAuth as Partial<SubmitAuth> | undefined;
  if (!auth || typeof auth !== 'object') return refuse('no recorded submit credential');
  if (auth.kind !== 'session') return refuse(`submitted with a ${String(auth.kind)} credential`);
  if (typeof auth.impersonatedBy !== 'number' || !actors.includes(auth.impersonatedBy))
    return refuse('not submitted by an auto-ship actor');
  return OK;
}

/** Beyond the queue lane (which already refuses scope flags): no finding of ANY severity. */
function findingsVerdict(counts: Record<string, number> | null): Verdict {
  if (!counts) return refuse('agent findings unreadable');
  const total = Object.values(counts).reduce((n, c) => n + (c > 0 ? c : 0), 0);
  if (total > 0) return refuse(`${total} agent finding(s)`);
  return OK;
}

function ratingRank(rating: unknown): number {
  if (typeof rating !== 'string') return -1;
  return (APP_SUB_LISTING_CONTENT_RATINGS as readonly string[]).indexOf(rating.toLowerCase());
}

/** One manifest diff changes only allowlisted fields. */
function diffVerdict(summary: unknown): Verdict {
  const diff = summary as {
    kind?: string;
    added?: unknown;
    removed?: unknown;
    changed?: unknown;
    registryExports?: unknown;
    storageExtensions?: unknown;
  } | null;
  if (!diff || diff.kind !== 'update') return refuse('no upgrade diff recorded');
  if (diff.registryExports != null) return refuse('registry exports change');
  if (diff.storageExtensions != null) return refuse('storage extensions change');
  if (!Array.isArray(diff.added) || !Array.isArray(diff.removed) || !Array.isArray(diff.changed))
    return refuse('manifest diff unreadable');
  const fields = [
    ...diff.added,
    ...diff.removed,
    ...diff.changed.map((c) => (c as { field?: unknown } | null)?.field),
  ];
  const outside = fields.filter(
    (f) => typeof f !== 'string' || !AUTOSHIP_MANIFEST_FIELD_ALLOWLIST.has(f)
  );
  if (outside.length > 0)
    return refuse(`manifest field(s) outside the allowlist: ${outside.join(', ')}`);
  return OK;
}

/** Nothing grows against the live app, and only allowlisted manifest fields change. */
function growthVerdict(row: AutoshipRow, app: AutoshipApp): Verdict {
  const manifest = (row.manifest ?? {}) as Record<string, unknown>;
  const scopes = manifest.scopes;
  if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== 'string'))
    return refuse('scopes unreadable');
  const approved = new Set(app.approvedScopes);
  const grown = (scopes as string[]).filter((s) => !approved.has(s));
  if (grown.length > 0) return refuse(`new scope(s): ${grown.join(', ')}`);
  const next = ratingRank(manifest.contentRating);
  const live = ratingRank(app.contentRating);
  if (next < 0 || live < 0) return refuse('content rating unreadable');
  if (next > live) return refuse('content rating raised');

  const approvedDiff = diffVerdict(row.manifestDiffSummary);
  if (!approvedDiff.ok) return approvedDiff;
  const liveDiff = diffVerdict(app.liveManifestDiff);
  if (!liveDiff.ok) return refuse(`against the live app: ${liveDiff.reason}`);
  return OK;
}

/** The review queue's signals for the row, as `readPendingReviewSignalsFromPrimary` returns them. */
export type AutoshipSignals = Pick<
  NonNullable<Parameters<typeof reviewRowLane>[0]['signals']>,
  'previewState' | 'previewBootCheck' | 'agentReview'
> & { openHoldCount: number | null; buildGate: string; previewBootCheckUnverified: boolean };

export type AutoshipInputs = {
  row: AutoshipRow;
  app: AutoshipApp | null;
  /** From {@link parseAutoshipActors}. */
  actors: readonly number[];
  /**
   * The submitting moderator may still act as CivitaiOfficial (pair allowlisted, brake on), read
   * at decision time; null = unreadable. The act-as checks at submit do not cover a later change.
   */
  actAsStillAllowed: boolean | null;
  /** The review repo's HEAD tree is the stored bundle's tree; false when unsure. */
  reviewTreeMatchesBundle: boolean;
  /** The app has a listing revision waiting for a moderator. */
  pendingListingRevision: boolean;
  /** null: unreadable, or the request is no longer pending. */
  signals: AutoshipSignals | null;
  /** The live listing's media split; null = unreadable; 'no-listing' = no on-site listing. */
  mediaSplit: boolean | null | 'no-listing';
};

/** Every rule, in order. `mediaSplit` is the decision the approve carries forward unchanged. */
export function autoshipDecision(
  input: AutoshipInputs
): { ok: true; mediaSplit: 'split' | 'rate-mature' } | Refusal {
  const identity = identityVerdict(input.row, input.app, input.actors);
  if (!identity.ok) return identity;
  if (input.actAsStillAllowed !== true)
    return refuse(
      input.actAsStillAllowed === null
        ? 'act-as brake unreadable'
        : 'act-as no longer allowed (brake off or pair removed)'
    );
  if (input.pendingListingRevision) return refuse('a listing revision is pending');
  if (!input.reviewTreeMatchesBundle)
    return refuse('the reviewed source differs from the bundle that would ship');

  const { signals } = input;
  if (!signals || signals.agentReview === undefined) return refuse('review signals unreadable');
  const lane = reviewRowLane({
    signals: { ...signals, sensitiveCount: 0 },
    listingEditCheck: null,
    openHoldCount: signals.openHoldCount,
  });
  if (lane.lane !== 'agent-clean') return refuse(`lane ${lane.lane}: ${lane.reasons.join('; ')}`);
  if (signals.buildGate !== 'verified') return refuse('review build not verified');
  if (signals.previewBootCheckUnverified !== false) return refuse('boot check not verified');
  const display = agentReviewDisplay(signals.agentReview ?? null);
  const findings = findingsVerdict(display.counts ?? null);
  if (!findings.ok) return findings;

  const growth = growthVerdict(input.row, input.app as AutoshipApp);
  if (!growth.ok) return growth;

  if (input.mediaSplit === 'no-listing') return refuse('no on-site listing');
  if (input.mediaSplit === null) return refuse('media split unreadable');
  return { ok: true, mediaSplit: input.mediaSplit ? 'split' : 'rate-mature' };
}

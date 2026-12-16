import { letStepCallsReachGate, type AssistantTool, type ToolResult } from './tool';
import type { AssistantListing } from './listing-state';

/**
 * Offers the user a Submit for review button. The tool submits nothing: the page sends the app to the
 * moderator review queue, as the user, only when they press that button.
 */
export const SUBMIT_FOR_REVIEW = 'submit_for_review';

/** What a `submit_for_review` call that passed the gate returns; the page shows the button for it. */
export interface SubmitOffer {
  awaitsUser: true;
  /** This offer's id, per gate: an offer restored from an earlier visit never matches the page's. */
  submit: string;
  note: string;
  /**
   * The user's own version of the app that waits for moderator review now: civitai replaces it
   * with this submission (its store listing and media are kept). Absent when none was found.
   */
  replaces?: SubmitReplaces;
  /**
   * The store listing that goes with this submission, as civitai read it when the offer was made
   * (`listing-state.ts`): the card shows each of its pieces. Absent where no listing is read.
   */
  listing?: AssistantListing;
}

export interface SubmitReplaces {
  /** The version in review. */
  version: string;
  /**
   * Set when block.manifest.json declared that same version: the call set it to `to` (the next
   * patch) before offering, so the two submissions can be told apart.
   */
  bumped?: { from: string; to: string };
}

/**
 * Where `submit_for_review` learns whether the open app has a version of the user's own in review,
 * and bumps block.manifest.json's version past it. Each may throw; a failed read is treated as
 * nothing in review (civitai still replaces it), a failed bump refuses the call.
 */
export interface ResubmitSource {
  /** The user's own version of the open app that waits for review (one a submit replaces), or null. */
  inReview(): Promise<{ version: string } | null>;
  /** The `version` block.manifest.json declares now, or null when it declares none. */
  manifestVersion(): Promise<string | null>;
  /** Sets block.manifest.json's `version` to `to`, leaving every other key as it is. */
  setManifestVersion(to: string): Promise<void>;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** `0.1.0` → `0.1.1`; a pre-release or build suffix is dropped. Null for a version that is not semver. */
export function nextPatchVersion(version: string): string | null {
  const match = SEMVER.exec(version.trim());
  if (!match) return null;
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

/** What block.manifest.json must say before a submit that replaces `inReview` (the next patch). */
export const sameVersionInReview = (inReview: string, next: string | null) =>
  `block.manifest.json declares version ${inReview}, the version waiting for review, so a new submission cannot be told apart from it. Set "version" to ${
    next ?? 'a higher version'
  } in block.manifest.json, tell the user in one sentence, then call submit_for_review again.`;

/**
 * The version in review a submit would replace, with block.manifest.json bumped past it when it
 * declares the same version. Null when nothing of the user's is in review, or it could not be read.
 */
export async function planResubmit(
  source: ResubmitSource | undefined
): Promise<SubmitReplaces | null> {
  if (!source) return null;
  let inReview: { version: string } | null;
  try {
    inReview = await source.inReview();
  } catch {
    return null;
  }
  if (!inReview) return null;
  const declared = await source.manifestVersion().catch(() => null);
  if (declared === null || declared.trim() !== inReview.version)
    return { version: inReview.version };
  const to = nextPatchVersion(declared);
  if (!to) throw new Error(sameVersionInReview(inReview.version, null));
  try {
    await source.setManifestVersion(to);
  } catch {
    throw new Error(sameVersionInReview(inReview.version, to));
  }
  return { version: inReview.version, bumped: { from: declared.trim(), to } };
}

/**
 * A {@link ResubmitSource} over the open app's block.manifest.json text, as each runner reads and
 * writes it (the runner through its sandbox tools, the page through the sandbox as the user).
 */
export function manifestResubmitSource(deps: {
  inReview(): Promise<{ version: string } | null>;
  readManifest(): Promise<string>;
  writeManifest(text: string): Promise<void>;
}): ResubmitSource {
  return {
    inReview: () => deps.inReview(),
    async manifestVersion() {
      const version = parseManifestObject(await deps.readManifest()).version;
      return typeof version === 'string' ? version : null;
    },
    async setManifestVersion(to) {
      await deps.writeManifest(withManifestVersion(await deps.readManifest(), to));
    },
  };
}

/** `text` (block.manifest.json) as a JSON object, or null when it is not one. Never throws. */
export function manifestObjectOf(text: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseManifestObject(text: string): Record<string, unknown> {
  const manifest = manifestObjectOf(text);
  if (!manifest) throw new Error('block.manifest.json is not a JSON object');
  return manifest;
}

/** `text` (block.manifest.json) with `version` set to `to`, every other key and the indent kept. */
export function withManifestVersion(text: string, to: string): string {
  const manifest = parseManifestObject(text);
  const indent = /^[{[]\s*\n([ \t]+)/.exec(text)?.[1] ?? 2;
  const out = JSON.stringify({ ...manifest, version: to }, null, indent);
  return text.endsWith('\n') ? `${out}\n` : out;
}

/** What a submit replaces, from a `submit_for_review` call's output; null when it replaces nothing. */
export function submitReplacesOf(output: unknown): SubmitReplaces | null {
  const replaces = (output as { replaces?: unknown } | null | undefined)?.replaces;
  if (!replaces || typeof replaces !== 'object') return null;
  const { version, bumped } = replaces as { version?: unknown; bumped?: unknown };
  if (typeof version !== 'string' || !version) return null;
  const b = bumped as { from?: unknown; to?: unknown } | undefined;
  return b && typeof b.from === 'string' && typeof b.to === 'string'
    ? { version, bumped: { from: b.from, to: b.to } }
    : { version };
}

/** The offer a finished call made, or null: refused, failed, a subagent's, or another tool. */
export function submitOfferOf({
  name,
  output,
  isError,
  refused,
  stopped,
  subagent,
}: ToolResult): string | null {
  if (name !== SUBMIT_FOR_REVIEW || isError || refused !== undefined || stopped) return null;
  if (subagent !== undefined) return null;
  const offer = output as Partial<SubmitOffer> | null | undefined;
  return offer?.awaitsUser === true && typeof offer.submit === 'string' ? offer.submit : null;
}

/**
 * `submit_for_review`, refused (by `refusal`) on exactly what refuses report_ready: the app must have
 * passed the preview check, the tests and the typecheck since its last change, with every checklist
 * item done.
 */
/** What the offer's note tells the assistant about the version it replaces. */
export const replacesNote = ({ version, bumped }: SubmitReplaces) =>
  `Version ${version} of this app is waiting for review: this submission replaces it (its store listing and media are kept), and the button says so.${
    bumped
      ? ` block.manifest.json declared ${bumped.from} too, so its version is now ${bumped.to}: tell the user you changed it and why.`
      : ''
  } Say in your sentence that it replaces the version in review.`;

export function createSubmitTool({
  refusal,
  nextId,
  buildCheck,
  resubmit,
  listing,
}: {
  /** Why the app may not be offered for review now; null when it may. */
  refusal: () => string | null | Promise<string | null>;
  /**
   * The store listing's check (`createGateCore`'s), run once `refusal` passed and before the build
   * check: a `refusal` (a required piece missing, or the listing unreadable) refuses the call; a
   * `listing` goes on the offer, for its card.
   */
  listing?: () => Promise<{ refusal: string } | { listing: AssistantListing | null }>;
  nextId: () => string;
  /**
   * The pre-submit build check (`build-check.ts`), run only once `refusal` passed: a `refusal`
   * refuses the call like any other; a `note` (the check could not run) is added to the offer's.
   */
  buildCheck?: () => Promise<{ refusal: string } | { note: string } | null>;
  /**
   * The user's own version in review, which the submit replaces (`planResubmit`): read once every
   * refusal and the build check passed; a manifest declaring that same version is bumped first.
   */
  resubmit?: ResubmitSource;
}): AssistantTool {
  return {
    description:
      'Offer to send the open app to Civitai’s moderators for review, so it can go in the App Store. Call it only when the user asks to submit or publish the app, on its own in its step. It is refused until the app passes what report_ready checks and, where its store listing is read, until the listing has an icon, a cover and a description; do what a refusal says, then call it again. It submits nothing: the user sees the app’s name and version with a Submit for review button, and only their press sends it. A version of theirs still waiting for review does not stop it: the new submission replaces that version (if block.manifest.json declares the same version, this call bumps its patch first and says so).',
    activity: 'Getting your app ready to submit…',
    inputSchema: { properties: {} },
    async execute() {
      await letStepCallsReachGate();
      const refused = await refusal();
      if (refused) throw new Error(refused);
      const listed = (await listing?.()) ?? null;
      if (listed && 'refusal' in listed) throw new Error(listed.refusal);
      const checked = (await buildCheck?.()) ?? null;
      if (checked && 'refusal' in checked) throw new Error(checked.refusal);
      const replaces = await planResubmit(resubmit);
      const offer: SubmitOffer = {
        awaitsUser: true,
        submit: nextId(),
        note:
          (checked ? `${checked.note} ` : '') +
          (replaces ? `${replacesNote(replaces)} ` : '') +
          (listed?.listing
            ? 'The user now sees the app’s name and version, the store listing that goes with it (each piece ticked, as Civitai has it now) and a Submit for review button. Tell them in one short sentence to press it to send the app and its listing to moderator review; nothing is sent until they do, and it goes live only once a moderator approves it. Your reply ends here.'
            : 'The user now sees the app’s name and version with a Submit for review button. Tell them in one short sentence to press it to send the app to moderator review; nothing is sent until they do, and it goes live only once a moderator approves it. Your reply ends here: once they press it, your next reply is told what the app’s store listing still needs, and offers to fix it.'),
        ...(replaces ? { replaces } : {}),
        ...(listed?.listing ? { listing: listed.listing } : {}),
      };
      return offer;
    },
  };
}

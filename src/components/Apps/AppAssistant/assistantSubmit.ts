import type {
  BeforeSendDetail,
  ChatToolCall,
  ChatToolResult,
  CivitaiChat,
} from '@civitai/components-chat/civitai-chat';
import {
  LISTING_FIXES,
  assistantListingOf,
  listingProblemCodeOf,
  submitOfferOf,
  submitReplacesOf,
  type SubmitReplaces,
  type AssistantListing,
  type ListingProblemCode as AssistantListingProblemCode,
  type SubmittedListing,
} from '@civitai/app-assistant';
import { APPS_RESTRICTED_MESSAGE } from '~/shared/constants/app-submit.constants';
import { REPLACE_DURING_APPROVE_CODE } from '~/shared/utils/publish-request-replaced';
import { OFFSITE_CHANGELOG_MAX } from '~/shared/utils/app-release-notes';
import {
  unjustifiedSensitiveScopes,
  type SensitiveScopeManifestInput,
} from '~/shared/constants/block-scope.constants';
import { getBase64 } from '~/utils/file-utils';
import type { SubmitListingReadiness } from '~/server/services/blocks/publish-request.service';
import type { ListingProblemCode } from '~/server/services/blocks/listing-problems';
import { FLOOR_PROBLEM_CODES } from '~/shared/utils/listing-publish-floor';
import { cliLeavesOut } from '~/shared/utils/app-bundle-paths';
import { BUTTON_STYLE, CARD_STYLE, line } from '~/components/Apps/AppAssistant/assistantCards';

/**
 * Submit for review from App Assistant: the user's press on the card a `submit_for_review` call shows
 * sends the app to the moderator review queue, through the same route and `submitVersion` service as
 * any other submission, signed in as the user. Nothing here can submit without that press.
 */

/** The session-authed submit route: the same gates as the CLI's token route, the same service. */
export const SUBMIT_VERSION_ROUTE = '/api/blocks/submit-version';
/** At the bundle's root, as `submitVersion` reads it. */
export const MANIFEST_FILE = 'block.manifest.json';

export interface SubmitManifest {
  blockId: string;
  name: string;
  version: string;
}

/** The bundle the press sends, and what the card says it is. */
export interface PreparedSubmit {
  bundle: Blob;
  manifest: SubmitManifest;
  /** What the user typed in the card's optional "What's new" box; kept across a retry. */
  changelog?: string;
}

export interface SubmitReceipt {
  publishRequestId: string;
  slug: string;
  version: string;
  /** What the submit route said about the app's store listing; absent when it said nothing. */
  listing?: SubmitListingNotice;
  /** The user's own version in review this submission replaced; absent when it replaced none. */
  replaced?: { publishRequestId: string; version: string };
}

/**
 * The store-listing half of a submit's answer (the route's `listing`), reduced to what the card
 * says: the route's `approvalBlocked` and `nextStep`, and what else the listing should have.
 */
export type SubmitListingNotice = Pick<SubmitListingReadiness, 'approvalBlocked' | 'nextStep'> & {
  /** Labels of the other problems that keep the listing from going live (e.g. a blocked image). */
  required: string[];
  /** Labels of the recommended-but-optional problems. */
  recommended: string[];
  /** Every problem the route named, by code (codes this build does not know are left out). */
  problems: SubmittedListing['problems'];
};

/**
 * The listing-problem codes the assistant names fixes for (`LISTING_FIXES`) are exactly civitai's: a
 * code added on either side alone fails the typecheck here (this file is in the root typecheck).
 */
type SameCodes = [ListingProblemCode] extends [AssistantListingProblemCode]
  ? [AssistantListingProblemCode] extends [ListingProblemCode]
    ? true
    : false
  : false;
const LISTING_CODES_MATCH: SameCodes = true;
void LISTING_CODES_MATCH;

/** `value` (the route's `listing`) as a notice, or `undefined` when it is absent or malformed. */
export function listingNoticeOf(value: unknown): SubmitListingNotice | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  const problems = Array.isArray(v.problems)
    ? (v.problems as unknown[]).filter(
        (p): p is { code: string; label: string; severity?: unknown } =>
          !!p &&
          typeof (p as { code?: unknown }).code === 'string' &&
          typeof (p as { label?: unknown }).label === 'string'
      )
    : [];
  const approvalBlocked = v.approvalBlocked === true;
  const nextStep = typeof v.nextStep === 'string' && v.nextStep ? v.nextStep : null;
  // Drop the floor problems only when nextStep words them; an update to a live listing has no nextStep.
  return {
    approvalBlocked,
    nextStep,
    required: problems
      .filter((p) => p.severity === 'blocking' && !(nextStep && FLOOR_PROBLEM_CODES.has(p.code)))
      .map((p) => p.label),
    recommended: problems.filter((p) => p.severity !== 'blocking').map((p) => p.label),
    problems: problems.flatMap((p) => {
      const code = listingProblemCodeOf(p.code);
      return code ? [{ code, blocking: p.severity === 'blocking' }] : [];
    }),
  };
}

/** What the next reply is told of a sent submit (`submittedListingNote`), or null when the route said nothing. */
export function submittedListingFrom(
  receipt: SubmitReceipt | undefined,
  app: string
): SubmittedListing | null {
  if (!receipt?.listing) return null;
  return {
    app,
    version: receipt.version,
    approvalBlocked: receipt.listing.approvalBlocked,
    problems: receipt.listing.problems,
  };
}

/** A submit that did not go through: `status` is the route's (0 when it could not be reached). */
export class SubmitError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'SubmitError';
  }
}

export const SUBMIT_UNREACHABLE = 'Civitai could not be reached. Try again in a moment.';

// One rule for the page's Submit for review and the server's source-repo writer.
export { cliLeavesOut };

/**
 * The app's files from its export, with paths relative to the app's root: the export holds them
 * under the app folder (`<app>/…`), which is taken off; an export with `block.manifest.json` at its
 * root is read as it is. Files outside the app folder are skipped unless `{ everyPath: true }` is
 * passed, which keeps every file at its path in the zip. Callers drop what they leave out.
 */
export async function readExportedAppFiles(
  exported: Blob,
  app: string,
  { everyPath = false }: { everyPath?: boolean } = {}
): Promise<Array<{ path: string; content: Uint8Array }>> {
  const { default: JSZip } = await import('jszip');
  const source = await JSZip.loadAsync(await exported.arrayBuffer());
  const prefix = everyPath || source.files[MANIFEST_FILE] ? '' : `${app}/`;
  const files: Array<{ path: string; content: Uint8Array }> = [];
  for (const [path, entry] of Object.entries(source.files)) {
    if (entry.dir || !path.startsWith(prefix)) continue;
    const rel = path.slice(prefix.length);
    if (!rel) continue;
    files.push({ path: rel, content: await entry.async('uint8array') });
  }
  return files;
}

/**
 * The bundle `civitai app submit` would send, from the app's export: a submission holds the app's
 * files at the root, less what `cliLeavesOut` drops. The export holds them under the app folder
 * (`<app>/…`), which is taken off; an export with `block.manifest.json` at its root is used as it is.
 *
 * 🔴 The sandbox export drops every `.env*` file except `.env.example` upstream (with dependencies,
 * build output, caches, logs and keys), so the bundle never carries one. That includes a root
 * `.env.production`, which the CLI would keep; nothing here adds dotenv files back.
 */
export async function submitBundleFromExport(exported: Blob, app: string): Promise<PreparedSubmit> {
  const { default: JSZip } = await import('jszip');
  const out = new JSZip();
  let manifestText: string | null = null;
  for (const { path: rel, content: bytes } of await readExportedAppFiles(exported, app)) {
    if (cliLeavesOut(rel)) continue;
    if (rel === MANIFEST_FILE) manifestText = new TextDecoder().decode(bytes);
    out.file(rel, bytes);
  }
  if (manifestText === null)
    throw new SubmitError(
      `Your app has no ${MANIFEST_FILE}, so it cannot be submitted. Ask App Assistant to add it.`,
      0
    );
  let manifest: Partial<SubmitManifest> & SensitiveScopeManifestInput;
  try {
    manifest = JSON.parse(manifestText) as Partial<SubmitManifest> & SensitiveScopeManifestInput;
  } catch {
    throw new SubmitError(
      `Your app's ${MANIFEST_FILE} is not valid JSON. Ask App Assistant to fix it.`,
      0
    );
  }
  const { blockId, name, version } = manifest ?? {};
  if (typeof blockId !== 'string' || typeof name !== 'string' || typeof version !== 'string')
    throw new SubmitError(
      `Your app's ${MANIFEST_FILE} needs a blockId, a name and a version. Ask App Assistant to fix it.`,
      0
    );
  // The folder exported is the app's: a manifest naming another blockId would submit another slug.
  if (blockId !== app)
    throw new SubmitError(
      `Your app's ${MANIFEST_FILE} names its blockId "${blockId}", not "${app}". Ask App Assistant to fix it.`,
      0
    );
  const unjustified = unjustifiedSensitiveScopes(manifest);
  if (unjustified.length) throw new SubmitError(unjustifiedScopesMessage(unjustified), 0);
  const bundle = await out.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  return { bundle, manifest: { blockId, name, version } };
}

/** Why the card offers no button for a manifest the submit would refuse for its sensitive scopes. */
export const unjustifiedScopesMessage = (scopes: readonly string[]) =>
  `Your app asks for ${scopes.join(', ')} without saying why it needs ${
    scopes.length === 1 ? 'it' : 'them'
  }. Ask App Assistant to add a reason for ${
    scopes.length === 1 ? 'it' : 'each'
  } to ${MANIFEST_FILE}, then submit again.`;

/** `blob` as base64, without the `data:` prefix. */
async function base64Of(blob: Blob): Promise<string> {
  const url = await getBase64(blob);
  return url.slice(url.indexOf(',') + 1);
}

/** `submitVersion`'s refusal of a version of an app another account owns. */
const OWNED_BY_ANOTHER = /^app \S+ is owned by another user;/;
/**
 * `submitVersion`'s refusal of a name another user's live listing or draft holds
 * (`slugTakenMessage`): the same way out as an app owned by another account, a new name.
 */
const SLUG_TAKEN = /^store slug "[^"]+" is already taken by another store listing;/;
export const NAME_TAKEN =
  'Not submitted: an app with this name already belongs to another account. Ask App Assistant to give your app a different name, then submit again.';
/** The route refused because a moderator is approving the version in review this would replace. */
export const BEING_APPROVED =
  'Not submitted: a moderator is approving the version waiting for review right now, so it cannot be replaced. Once that finishes, press the button again.';
/** A refusal whose words name a CLI command, which the user has no way to run. */
export const REFUSED_PLAINLY =
  'Not submitted: the submission was refused. Ask App Assistant to check the app, then submit again.';

/**
 * The route refused a bundle that lacks staff platform updates (`platform_update_missing`, 409).
 * Its own message names the CLI override, which the card cannot send: say what to do here instead.
 */
export function platformUpdateMissingRefusal(details: unknown): string {
  const updates = (details as { updates?: unknown } | null)?.updates;
  const ids = Array.isArray(updates)
    ? updates.flatMap((u) =>
        u && typeof (u as { id?: unknown }).id === 'string' ? [(u as { id: string }).id] : []
      )
    : [];
  const which = ids.length ? ` (${ids.join(', ')})` : '';
  return `Not submitted: this app does not contain the latest updates from Civitai staff yet${which}. Ask App Assistant to bring in the platform updates, then submit again.`;
}

/** What the user reads when the route refused: its own message, and what to do about it. */
function refusalMessage(status: number, message: string | null): string {
  if (message && (OWNED_BY_ANOTHER.test(message) || SLUG_TAKEN.test(message))) return NAME_TAKEN;
  // The service's messages are written for the CLI too; the card never shows a command to run.
  if (message && /\bcivitai app\b/.test(message)) return REFUSED_PLAINLY;
  if (status === 401) return 'You are signed out. Sign in again, then press Submit for review.';
  if (status === 403 && (message === null || message === APPS_RESTRICTED_MESSAGE))
    return `Not submitted: ${APPS_RESTRICTED_MESSAGE}. Your account cannot submit apps for review.`;
  // Refused for how the request came (another site, a token without full access), not who sent it.
  if (status === 403) return `Submitting was refused: ${message}`;
  if (status === 413) return 'Not submitted: this app is too large to submit.';
  if (status === 429)
    return 'Not submitted: too many submissions just now. Wait a minute, then press Submit for review again.';
  if (status === 400 && message)
    return `Not submitted: ${message}. Ask App Assistant to fix this, then submit again.`;
  return SUBMIT_UNREACHABLE;
}

/**
 * The optional "What's new" box: shown on the app's store page once the version is approved. It
 * writes into `prepared`, so the text survives the card re-rendering after a refused press.
 */
function changelogBox(prepared: PreparedSubmit): HTMLLabelElement {
  const label = document.createElement('label');
  label.style.cssText = 'display:block;margin-top:8px';
  label.append(line("What's new in this version (optional, shown on your app's page)"));
  const box = document.createElement('textarea');
  box.rows = 3;
  box.maxLength = OFFSITE_CHANGELOG_MAX;
  box.value = prepared.changelog ?? '';
  box.style.cssText =
    'display:block;width:100%;box-sizing:border-box;margin-top:4px;padding:6px;border-radius:6px;border:1px solid var(--civitai-color-border, #8884);font:inherit;background:transparent;color:inherit';
  box.setAttribute('data-testid', 'app-assistant-submit-changelog');
  box.addEventListener('input', () => {
    prepared.changelog = box.value;
  });
  label.append(box);
  return label;
}

/** Sends `prepared` to the review queue as the signed-in user. */
export async function sendForReview(
  prepared: PreparedSubmit,
  fetchImpl: typeof fetch = (...args) => fetch(...args)
): Promise<SubmitReceipt> {
  let res: Response;
  try {
    res = await fetchImpl(SUBMIT_VERSION_ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bundleBase64: await base64Of(prepared.bundle),
        ...(prepared.changelog?.trim() ? { changelog: prepared.changelog.trim() } : {}),
      }),
    });
  } catch {
    throw new SubmitError(SUBMIT_UNREACHABLE, 0);
  }
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || typeof data?.publishRequestId !== 'string') {
    const message =
      typeof data?.message === 'string'
        ? data.message
        : typeof data?.error === 'string'
        ? data.error
        : null;
    if (data?.code === 'platform_update_missing')
      throw new SubmitError(platformUpdateMissingRefusal(data.details), res.status);
    if (data?.code === REPLACE_DURING_APPROVE_CODE)
      throw new SubmitError(BEING_APPROVED, res.status);
    throw new SubmitError(refusalMessage(res.ok ? 0 : res.status, message), res.status);
  }
  return {
    publishRequestId: data.publishRequestId,
    slug: typeof data.slug === 'string' ? data.slug : prepared.manifest.blockId,
    version: typeof data.version === 'string' ? data.version : prepared.manifest.version,
    listing: listingNoticeOf(data.listing),
    ...(replacedOf(data.replaced) ? { replaced: replacedOf(data.replaced)! } : {}),
  };
}

/** The route's `replaced`, or null when absent or malformed. */
function replacedOf(value: unknown): { publishRequestId: string; version: string } | null {
  const v = value as { publishRequestId?: unknown; version?: unknown } | null | undefined;
  return v && typeof v.publishRequestId === 'string' && typeof v.version === 'string'
    ? { publishRequestId: v.publishRequestId, version: v.version }
    : null;
}

export const SUBMIT_BUTTON_TEXT = 'Submit for review';
/** The button when the submit replaces the user's own version waiting for review. */
export const SUBMIT_REPLACING_BUTTON_TEXT = 'Submit this update (replaces the version in review)';
/** What the card says about the version it replaces, and the manifest bump the offer made. */
export const replacesLine = ({ version, bumped }: SubmitReplaces) =>
  `Version ${version} is waiting for review. Submitting replaces it; your store listing and its images are kept.${
    bumped
      ? ` App Assistant set block.manifest.json's version from ${bumped.from} to ${bumped.to}, so the two can be told apart.`
      : ''
  }`;
/** A bundle that still declares the version in review (the offer's bump did not land). */
export const stillInReviewVersion = (version: string) =>
  `Not submitted: block.manifest.json still declares version ${version}, the version waiting for review. Ask App Assistant to raise the version, then submit again.`;
export const OFFER_CLOSED =
  'This offer closed because the conversation moved on. Ask App Assistant to submit the app again.';
export const submittedText = ({ name, version }: SubmitManifest, replaced?: { version: string }) =>
  `Submitted ${name} ${version} for review${
    replaced ? `, replacing version ${replaced.version}` : ''
  }. It is built first; once the build passes, a moderator reviews it before it goes live in the App Store.`;

export interface SubmitCardsDeps {
  /** The app (by sandbox name) as the bundle a press would send. */
  prepare(sandbox: string): Promise<PreparedSubmit>;
  send(prepared: PreparedSubmit): Promise<SubmitReceipt>;
  /**
   * The press sent app `app` (by key): the receipt, for the next reply to be told. With `followUp`,
   * a sent card whose listing still needs something has a button that asks App Assistant to help.
   */
  sent?(receipt: SubmitReceipt, app: string): void;
  /**
   * Sends {@link LISTING_FOLLOW_UP_MESSAGE} as the user's message. Resolves whether it went (or
   * waits to go): `false`, or a rejection, gives the card's button back so the user can press
   * it again. The chat says why a message did not go itself (`sendAsUser`).
   */
  followUp?(): Promise<boolean>;
  /**
   * The store listing card for the listing an offer carries (`listingCards.cardFor`): the card
   * shows what goes in with the submission, each piece as civitai read it when the offer was made.
   */
  listingCard?(listing: AssistantListing): HTMLElement;
  /** A sent submit's listing card for app `app`, read now (`listingCards.cardForApp`): In review. */
  sentListingCard?(app: string): HTMLElement;
}

/** A sent submit the page holds for the next reply, and whether a message has carried it yet. */
export type HeldSubmit = { listing: SubmittedListing; seen: boolean };

/**
 * The held submit after a message is sent: told to the reply to the first message after the press,
 * and gone at the next one. An edit of a message asks its reply again, so it leaves it as it was.
 */
export function heldSubmitAfterSend(held: HeldSubmit | null, edit: boolean): HeldSubmit | null {
  if (!held || edit) return held;
  return held.seen ? null : { ...held, seen: true };
}

/** The store listing a `submit_for_review` offer carries, or null. */
function offeredListingOf(output: unknown): AssistantListing | null {
  return assistantListingOf((output as { listing?: unknown } | null | undefined)?.listing);
}

/** The sent card's button, and the message it sends as the user's. */
export const LISTING_FOLLOW_UP_BUTTON = 'Help me finish the listing';
export const LISTING_FOLLOW_UP_MESSAGE =
  'I sent my app for review. Help me finish its store listing.';

/** What {@link sendAsUser} needs of the chat: its `send()` and its `before-send` event. */
export type UserMessageChat = Pick<
  CivitaiChat,
  'send' | 'addEventListener' | 'removeEventListener'
>;

/**
 * Sends `text` as the user's message, and resolves whether it went (or waits to go).
 *
 * The chat's `send()` resolves the same way whether the message went or not: it says nothing
 * when a reply is running, keeps the message in the box while the chat holds, and toasts a
 * refused Buzz grant. What tells them apart is its `before-send` event, which fires only for a
 * message about to go, and which the page may cancel (`preventDefault`) or keep back to send
 * later (`queue`). So: it went exactly when a `before-send` for these words fired and was not
 * cancelled. A reply that then fails is the chat's to show and retry; the message itself went.
 */
export async function sendAsUser(chat: UserMessageChat | null, text: string): Promise<boolean> {
  if (!chat) return false;
  let event: Event | null = null;
  const listener = (e: Event) => {
    if ((e as CustomEvent<BeforeSendDetail>).detail?.text === text) event = e;
  };
  chat.addEventListener('before-send', listener);
  try {
    await chat.send(text);
  } finally {
    chat.removeEventListener('before-send', listener);
  }
  // Read after `send()` resolved, so every listener (the page's included) has had its say.
  const seen = event as Event | null;
  return !!seen && !seen.defaultPrevented;
}

/** The heading over the recommended listing items on a sent card. */
export const LISTING_RECOMMENDED_HEADING = 'Recommended for your store listing:';

export interface SubmitCards {
  /** The card for a `submit_for_review` call; the default card for one that offered nothing. */
  render(call: ChatToolCall): HTMLElement | undefined;
  /** Every finished call, as the page hears of it: an offer opens; any later call closes it. */
  onToolResult(result: ChatToolResult, sandbox: string | null): void;
  /** The conversation moved on (a new reply, a message): the open offer closes. */
  withdraw(): void;
  /** Another app opened (by sandbox name): an offer made for a different one closes. */
  appChanged(sandbox: string | null): void;
}

/** `waiting`: shown, but not (yet) the open offer: the page may hear of the call after it shows it. */
type Phase = 'waiting' | 'preparing' | 'ready' | 'sending' | 'sent' | 'closed';

interface Card {
  el: HTMLElement;
  phase: Phase;
  /** The version in review the offer said this submit replaces; null when none. */
  replaces: SubmitReplaces | null;
  /** The store listing the offer read, which goes in with the submission; null when none. */
  listing: AssistantListing | null;
  /** Its listing card, made once: the offer is drawn again after a refused press. */
  listingEl?: HTMLElement;
  /** The offer closed while it was being sent: a failed send gives no button back. */
  withdrawn?: true;
}

/**
 * The Submit for review cards. Only the offer the latest `submit_for_review` made gets a button, and
 * only until anything else happens in the conversation: the checks it passed were of the app as it
 * was then. An offer from an earlier visit has an id this page never issued, so it shows no button.
 */
export function createSubmitCards({
  prepare,
  send,
  sent,
  followUp,
  listingCard,
  sentListingCard,
}: SubmitCardsDeps): SubmitCards {
  const cards = new Map<string, Card>();
  let open: { id: string; sandbox: string } | null = null;

  const show = (card: Card, ...children: HTMLElement[]) => {
    const title = document.createElement('div');
    title.textContent = 'Submit for review';
    title.style.fontWeight = '600';
    card.el.replaceChildren(title, ...children);
  };

  const close = (card: Card) => {
    if (card.phase === 'sending') card.withdrawn = true;
    if (card.phase !== 'preparing' && card.phase !== 'ready') return;
    card.phase = 'closed';
    show(card, line(OFFER_CLOSED));
  };

  /**
   * What a sent card says about the store listing: the step approval waits on (icon + cover),
   * anything else that keeps it from going live, then what is recommended. The submit itself
   * stands either way: the developer can add art while it waits for review.
   */
  const listingLines = (notice: SubmitListingNotice | undefined): HTMLElement[] => {
    if (!notice) return [];
    const out: HTMLElement[] = [];
    if (notice.nextStep) {
      const next = line(notice.nextStep, 'alert');
      next.setAttribute('data-testid', 'app-assistant-submit-listing-next-step');
      out.push(next);
    }
    for (const label of notice.required) out.push(line(label, 'alert'));
    if (notice.recommended.length) {
      const box = document.createElement('div');
      box.setAttribute('data-testid', 'app-assistant-submit-listing-recommended');
      const list = document.createElement('ul');
      list.style.cssText = 'margin:4px 0 0;padding-left:20px';
      for (const label of notice.recommended) {
        const item = document.createElement('li');
        item.textContent = label;
        list.append(item);
      }
      box.append(line(LISTING_RECOMMENDED_HEADING), list);
      out.push(box);
    }
    // Something App Assistant can help with: one press asks it to (a message, as the user's).
    // Not for a listing whose only open item clears by itself (a scan): there is nothing to help with.
    const actionable =
      !!notice.nextStep || notice.problems.some((p) => LISTING_FIXES[p.code].by !== 'wait');
    if (followUp && actionable) {
      const help = document.createElement('button');
      help.type = 'button';
      help.textContent = LISTING_FOLLOW_UP_BUTTON;
      help.style.cssText = BUTTON_STYLE;
      help.setAttribute('data-testid', 'app-assistant-submit-listing-follow-up');
      // Disabled while it is sent, and for good once it went: one press, one message. A message
      // that did not go (the chat was replying or holding, the page kept it back, or the send
      // threw) gives the button back, so the user can ask again.
      help.addEventListener('click', () => {
        if (help.disabled) return;
        help.disabled = true;
        new Promise<boolean>((resolve) => resolve(followUp())).then(
          (went) => {
            if (!went) help.disabled = false;
          },
          () => {
            help.disabled = false;
          }
        );
      });
      out.push(help);
    }
    return out;
  };

  const offerButton = (card: Card, prepared: PreparedSubmit, error?: string) => {
    const { name, version, blockId } = prepared.manifest;
    const what = line(`${name} ${version} (${blockId})`);
    what.setAttribute('data-testid', 'app-assistant-submit-what');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = card.replaces ? SUBMIT_REPLACING_BUTTON_TEXT : SUBMIT_BUTTON_TEXT;
    button.style.cssText = BUTTON_STYLE;
    button.addEventListener('click', () => void press(card, prepared, button));
    const note = line('A moderator reviews it before it goes live.');
    const replaces = card.replaces ? [line(replacesLine(card.replaces))] : [];
    replaces[0]?.setAttribute('data-testid', 'app-assistant-submit-replaces');
    if (card.listing && listingCard) card.listingEl ??= listingCard(card.listing);
    const listing = card.listingEl ? [card.listingEl] : [];
    show(
      card,
      what,
      ...replaces,
      ...listing,
      note,
      changelogBox(prepared),
      ...(error ? [line(error, 'alert')] : []),
      button
    );
  };

  const press = async (card: Card, prepared: PreparedSubmit, button: HTMLButtonElement) => {
    if (card.phase !== 'ready') return;
    card.phase = 'sending';
    button.disabled = true;
    button.textContent = 'Submitting…';
    try {
      const receipt = await send(prepared);
      card.phase = 'sent';
      // The bundle's blockId is the app's key (`submitBundleFromExport` refuses any other).
      sent?.(receipt, prepared.manifest.blockId);
      // The listing went in with it: its card, read now, says it is in review. With it, the route's listing notes and "Help me finish the listing"
      // are not shown: they would say the same thing differently while the listing is in review.
      show(
        card,
        line(submittedText(prepared.manifest, receipt?.replaced), 'status'),
        ...(sentListingCard
          ? [sentListingCard(prepared.manifest.blockId)]
          : listingLines(receipt?.listing))
      );
    } catch (error) {
      const message = error instanceof SubmitError ? error.message : SUBMIT_UNREACHABLE;
      // Refused for who the user is or how the request came: pressing again changes nothing.
      if (error instanceof SubmitError && (error.status === 403 || error.status === 401)) {
        card.phase = 'sent';
        show(card, line(message, 'alert'));
        return;
      }
      // The conversation moved on while it was sent: the app may have changed since it was checked.
      if (card.withdrawn) {
        card.phase = 'closed';
        show(card, line(message, 'alert'), line(OFFER_CLOSED));
        return;
      }
      card.phase = 'ready';
      offerButton(card, prepared, message);
    }
  };

  const start = (card: Card, sandbox: string) => {
    card.phase = 'preparing';
    show(card, line('Packaging your app…', 'status'));
    prepare(sandbox).then(
      (prepared) => {
        if (card.phase !== 'preparing') return;
        // Two submissions with one version cannot be told apart: no button while the app still
        // declares the version in review.
        if (card.replaces && prepared.manifest.version.trim() === card.replaces.version) {
          card.phase = 'closed';
          show(card, line(stillInReviewVersion(card.replaces.version), 'alert'));
          return;
        }
        card.phase = 'ready';
        offerButton(card, prepared);
      },
      (error) => {
        if (card.phase !== 'preparing') return;
        card.phase = 'closed';
        const message =
          error instanceof Error && error.message
            ? error.message
            : 'Your app could not be packaged.';
        show(card, line(`Not submitted: ${message}`, 'alert'));
      }
    );
  };

  /** The card for offer `id`: made once, then the same element on every render. */
  const cardFor = (
    id: string,
    replaces: SubmitReplaces | null,
    listing: AssistantListing | null
  ) => {
    let card = cards.get(id);
    if (card) return card;
    const el = document.createElement('div');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'Submit for review');
    el.style.cssText = CARD_STYLE;
    card = { el, phase: 'waiting', replaces, listing };
    show(card);
    cards.set(id, card);
    if (open?.id === id) start(card, open.sandbox);
    return card;
  };

  const withdraw = () => {
    open = null;
    for (const card of cards.values()) close(card);
  };

  return {
    render(call) {
      const id = submitOfferOf({
        name: call.name,
        input: call.input,
        output: call.output,
        isError: call.state === 'error',
      });
      if (call.state !== 'done' || !id) return undefined;
      return cardFor(id, submitReplacesOf(call.output), offeredListingOf(call.output)).el;
    },
    onToolResult(result, sandbox) {
      const id = submitOfferOf(result);
      // A later call (in this reply or a subagent's) may have changed the app since it was checked.
      withdraw();
      if (!id || !sandbox) return;
      open = { id, sandbox };
      const card = cards.get(id);
      if (card?.phase === 'waiting') {
        card.replaces ??= submitReplacesOf(result.output);
        card.listing ??= offeredListingOf(result.output);
        start(card, sandbox);
      }
    },
    withdraw,
    appChanged(sandbox) {
      if (open && open.sandbox !== sandbox) withdraw();
    },
  };
}

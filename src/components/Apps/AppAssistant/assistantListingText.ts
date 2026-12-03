import type { ChatToolCall, ChatToolResult } from '@civitai/components-chat/civitai-chat';
import {
  LISTING_TEXT_FIELDS,
  listingTextOfferOf,
  type ListingTextChanges,
  type ListingTextField,
  type ListingTextOffer,
} from '@civitai/app-assistant';
import { manifestListingTextError } from '~/server/services/block-manifest-validator.service';
import {
  BUTTON_STYLE,
  CARD_STYLE,
  SECONDARY_STYLE,
  line,
  tellAssistant,
} from '~/components/Apps/AppAssistant/assistantCards';
import { MANIFEST_FILE } from '~/components/Apps/AppAssistant/assistantSubmit';
import { callSandboxTool, toolResultOf } from '~/components/Apps/AppAssistant/previewTunnelStatus';

/**
 * The card an `update_listing_text` offer shows, on the page whichever side ran the reply. It reads
 * the open app's `block.manifest.json`, shows each key's old and new value, and refuses a value a
 * submit would refuse (`manifestListingTextError`, the manifest validator's own rule). Only the
 * user's press writes the file; nothing is submitted. After the write the card tells the assistant
 * (`tell`, {@link listingTextSavedMessage}), which then offers submit_for_review: an on-site listing takes these keys only from
 * the manifest of an approved version.
 */

/** Reads and writes the open app's `block.manifest.json`, whole. Both throw when they cannot. */
export interface ManifestFiles {
  read(app: string): Promise<string>;
  write(app: string, text: string): Promise<void>;
}

export interface ListingTextCardDeps {
  /** The app open now: a card writes only the app it was offered for, while it is open. */
  openApp: () => string | null;
  files: ManifestFiles;
  /**
   * Whether a version of `app` waits for moderator review now: then a new submit is refused, and the
   * card says the text goes in with the next submit after that review. Absent, or a failed read, and
   * the card says both cases.
   */
  versionInReview?: (app: string) => Promise<boolean>;
  /** Told once a press wrote the file, with whether a version was waiting for review. */
  onSaved?: (app: string, saved: { versionInReview: boolean | null }) => void;
  /** Sends a chat message as the user: told {@link listingTextSavedMessage} once a press saved. */
  tell?: (text: string) => void;
}

export const LISTING_TEXT_LABELS: Record<ListingTextField, string> = {
  description: 'Description',
  tagline: 'Tagline',
  category: 'Category',
  repository: 'Source repository',
  bugs: 'Issue tracker',
};
export const listingTextTitle = (app: string) => `Listing text for ${app}`;
export const NOT_SET = '(not set)';
export const LISTING_TEXT_REVIEW_NOTE =
  'Saving writes these to block.manifest.json. They go to moderator review with your next submit. If the app is already live, its store listing keeps the current text until a moderator approves that version.';
/** Instead of the last sentence of {@link LISTING_TEXT_REVIEW_NOTE} when the review state is known. */
export const LISTING_TEXT_IN_REVIEW_NOTE =
  'Saving writes these to block.manifest.json. A version of this app is waiting for review, so they go in with your next submit after that review. Until a moderator approves a version with them, the store listing keeps its current text.';
export const LISTING_TEXT_UNKNOWN_REVIEW_NOTE =
  'If a version is already waiting for review, they go in with your next submit after that review.';
export const LISTING_TEXT_CATEGORY_NOTE =
  'The store takes the category from block.manifest.json only while the app has no category yet. Once it has one, only a moderator can change it.';
export const LISTING_TEXT_REPOSITORY_NOTE =
  'A repository link here replaces a source link published from Civitai.';
export const LISTING_TEXT_REFUSED =
  'Civitai would refuse this at submit, so it cannot be saved. Ask App Assistant for a different value.';
export const LISTING_TEXT_BUTTON = 'Save to block.manifest.json';
export const LISTING_TEXT_DONE =
  'Saved to block.manifest.json. It goes to moderator review with your next submit.';
export const LISTING_TEXT_DONE_IN_REVIEW =
  'Saved to block.manifest.json. It goes to moderator review with your next submit, after the version waiting now is reviewed.';
export const LISTING_TEXT_FAILED = 'Could not save just now. Press the button to try again.';
export const LISTING_TEXT_UNREADABLE =
  'Could not read your app’s block.manifest.json just now. Press the button to try again.';
export const LISTING_TEXT_NOT_JSON =
  'Your app’s block.manifest.json is not valid JSON. Ask App Assistant to fix it first.';
export const LISTING_TEXT_CHANGED =
  'block.manifest.json changed since this card was shown. Check the values above and press the button again.';
export const LISTING_TEXT_NOT_OPEN = (app: string) =>
  `This is for ${app}, which is not the app open now. Open it and ask App Assistant again.`;
export const LISTING_TEXT_NOT_LIVE =
  'This offer is from an earlier visit. Ask App Assistant again to change the listing text.';
/** What the page says in the chat, as the user, once a press saved the text. */
export const LISTING_TEXT_SAVED_MESSAGE = 'I saved the new listing text to block.manifest.json.';
export const LISTING_TEXT_SAVED_IN_REVIEW_MESSAGE =
  'I saved the new listing text to block.manifest.json. A version is still waiting for review.';
/** What the page says in the chat once a press saved the text: the rule then offers a submit, or not. */
export const listingTextSavedMessage = (versionInReview: boolean | null) =>
  versionInReview ? LISTING_TEXT_SAVED_IN_REVIEW_MESSAGE : LISTING_TEXT_SAVED_MESSAGE;

/** Whether a review read (`get_review_feedback`'s) has a version submission still pending. */
export function versionInReviewOf(
  review: { submissions: readonly { kind: string; status: string }[] } | null
): boolean {
  return !!review?.submissions.some((s) => s.kind === 'version' && s.status === 'pending');
}

/** Why a submit would refuse each value, by key; empty when it would take them all. */
export function listingTextProblems(
  changes: ListingTextChanges
): Partial<Record<ListingTextField, string>> {
  const problems: Partial<Record<ListingTextField, string>> = {};
  for (const field of LISTING_TEXT_FIELDS) {
    const value = changes[field];
    if (value === undefined) continue;
    // The validator has no rule for `description`; the tool already refused a blank one.
    const error = field === 'description' ? null : manifestListingTextError(field, value);
    if (error !== null) problems[field] = error;
  }
  return problems;
}

class ManifestNotJson extends Error {}

function parseManifest(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ManifestNotJson();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ManifestNotJson();
  return value as Record<string, unknown>;
}

/** How the card shows a manifest value: a string as it is, an absent key as {@link NOT_SET}. */
function shownValue(value: unknown): string {
  if (value === undefined || value === null) return NOT_SET;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** The manifest's current value of each changed key, as the card shows it. */
export function currentListingText(
  manifestText: string,
  changes: ListingTextChanges
): Partial<Record<ListingTextField, string>> {
  const manifest = parseManifest(manifestText);
  const out: Partial<Record<ListingTextField, string>> = {};
  for (const field of LISTING_TEXT_FIELDS)
    if (changes[field] !== undefined) out[field] = shownValue(manifest[field]);
  return out;
}

/** `manifestText` with the changes set, every other key kept in its place. */
export function withListingText(manifestText: string, changes: ListingTextChanges): string {
  return `${JSON.stringify({ ...parseManifest(manifestText), ...changes }, null, 2)}\n`;
}

/** The app's manifest through its sandbox's own `read_file` and `write_file`, as the user. */
export function sandboxManifestFiles(
  mcpUrl: string,
  getToken: (opts?: { refresh?: boolean }) => Promise<string>,
  fetchImpl?: typeof fetch
): ManifestFiles {
  return {
    async read(app) {
      const body = await callSandboxTool(
        mcpUrl,
        getToken,
        'read_file',
        { path: `${app}/${MANIFEST_FILE}` },
        fetchImpl
      );
      const result = body === null ? null : toolResultOf(body);
      if (!result || result.isError || result.text === undefined)
        throw new Error('read_file failed');
      const text = wholeTextOf(result.text);
      if (text === null) throw new Error('read_file did not answer the whole file');
      return text;
    },
    async write(app, text) {
      const body = await callSandboxTool(
        mcpUrl,
        getToken,
        'write_file',
        { path: `${app}/${MANIFEST_FILE}`, content: text },
        fetchImpl
      );
      const result = body === null ? null : toolResultOf(body);
      if (!result || result.isError) throw new Error('write_file failed');
    },
  };
}

/** `read_file`'s file text, only when it is the whole file (not cut off, as many bytes as it has). */
function wholeTextOf(answer: string): string | null {
  try {
    const read = JSON.parse(answer) as { content?: unknown; size?: unknown; truncated?: unknown };
    if (typeof read.content !== 'string' || read.truncated === true) return null;
    if (
      typeof read.size === 'number' &&
      new TextEncoder().encode(read.content).length !== read.size
    )
      return null;
    return read.content;
  } catch {
    return null;
  }
}

export interface ListingTextCards {
  /** The card for an `update_listing_text` call; the default card for one that offered nothing. */
  render(call: ChatToolCall): HTMLElement | undefined;
  /** Every finished call, as the page hears of it: an offer heard here gets a button. */
  onToolResult(result: ChatToolResult): void;
}

type Phase = 'waiting' | 'loading' | 'ready' | 'sending' | 'done' | 'closed';

interface Card {
  el: HTMLElement;
  offer: ListingTextOffer;
  phase: Phase;
  /** The old values the card shows, which a press checks are still the file's. */
  shown: Partial<Record<ListingTextField, string>> | null;
  /** Whether a version waits for review, as read when the card loaded; null when unknown. */
  inReview: boolean | null;
}

export function createListingTextCards(deps: ListingTextCardDeps): ListingTextCards {
  const cards = new Map<string, Card>();
  const live = new Set<string>();

  const rows = (card: Card) => {
    const out: HTMLElement[] = [];
    for (const field of LISTING_TEXT_FIELDS) {
      const value = card.offer.changes[field];
      if (value === undefined) continue;
      const row = document.createElement('div');
      row.setAttribute('data-testid', `app-assistant-listing-text-${field}`);
      row.style.marginTop = '6px';
      const label = line(LISTING_TEXT_LABELS[field]);
      label.style.fontWeight = '600';
      const children: HTMLElement[] = [label];
      if (card.shown) {
        const was = line(`Now: ${card.shown[field] ?? NOT_SET}`);
        was.setAttribute('data-testid', `app-assistant-listing-text-${field}-old`);
        children.push(was);
      }
      const next = line(`New: ${value}`);
      next.setAttribute('data-testid', `app-assistant-listing-text-${field}-new`);
      children.push(next);
      row.replaceChildren(...children);
      out.push(row);
    }
    return out;
  };

  const notes = (card: Card) => [
    ...(card.inReview === true
      ? [line(LISTING_TEXT_IN_REVIEW_NOTE)]
      : card.inReview === false
      ? [line(LISTING_TEXT_REVIEW_NOTE)]
      : [line(LISTING_TEXT_REVIEW_NOTE), line(LISTING_TEXT_UNKNOWN_REVIEW_NOTE)]),
    ...(card.offer.changes.category !== undefined ? [line(LISTING_TEXT_CATEGORY_NOTE)] : []),
    ...(card.offer.changes.repository !== undefined ? [line(LISTING_TEXT_REPOSITORY_NOTE)] : []),
  ];

  const show = (card: Card, ...children: HTMLElement[]) => {
    const title = document.createElement('div');
    title.textContent = listingTextTitle(card.offer.app);
    title.style.fontWeight = '600';
    card.el.replaceChildren(title, ...rows(card), ...notes(card), ...children);
  };

  const button = (card: Card, text: string, style: string, onPress: () => void) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = text;
    el.style.cssText = style;
    el.addEventListener('click', () => {
      el.disabled = true;
      onPress();
    });
    return el;
  };

  /** Ends the card with `text` and no button. */
  const close = (card: Card, text: string) => {
    card.phase = 'closed';
    show(card, line(text, 'alert'));
  };

  const offerSave = (card: Card, ...before: HTMLElement[]) => {
    card.phase = 'ready';
    show(
      card,
      ...before,
      button(card, LISTING_TEXT_BUTTON, BUTTON_STYLE, () => void press(card))
    );
  };

  const offerRetryLoad = (card: Card) => {
    card.phase = 'ready';
    show(
      card,
      line(LISTING_TEXT_UNREADABLE, 'alert'),
      button(card, 'Try again', SECONDARY_STYLE, () => void load(card))
    );
  };

  /** The file's current values for the changed keys; a failure is said on the card. */
  const readShown = async (card: Card) => {
    try {
      return currentListingText(await deps.files.read(card.offer.app), card.offer.changes);
    } catch (error) {
      if (error instanceof ManifestNotJson) close(card, LISTING_TEXT_NOT_JSON);
      else offerRetryLoad(card);
      return null;
    }
  };

  const load = async (card: Card) => {
    if (deps.openApp() !== card.offer.app)
      return close(card, LISTING_TEXT_NOT_OPEN(card.offer.app));
    card.phase = 'loading';
    show(card, line('Reading block.manifest.json…', 'status'));
    const shown = await readShown(card);
    if (!shown) return;
    card.shown = shown;
    card.inReview = deps.versionInReview
      ? await deps.versionInReview(card.offer.app).catch(() => null)
      : null;
    const problems = listingTextProblems(card.offer.changes);
    const fields = LISTING_TEXT_FIELDS.filter((field) => problems[field] !== undefined);
    if (fields.length > 0) {
      card.phase = 'closed';
      show(
        card,
        ...fields.map((field) =>
          line(`${LISTING_TEXT_LABELS[field]}: ${problems[field]}`, 'alert')
        ),
        line(LISTING_TEXT_REFUSED, 'alert')
      );
      return;
    }
    offerSave(card);
  };

  // 🔴 The only write. It reads the file again first, and writes only when the old values are still
  // the ones the card shows: the assistant (or the user) may have changed the file since.
  const press = async (card: Card) => {
    if (card.phase !== 'ready' || !card.shown) return;
    if (deps.openApp() !== card.offer.app)
      return close(card, LISTING_TEXT_NOT_OPEN(card.offer.app));
    card.phase = 'sending';
    let text: string;
    try {
      text = await deps.files.read(card.offer.app);
      const now = currentListingText(text, card.offer.changes);
      if (LISTING_TEXT_FIELDS.some((field) => now[field] !== card.shown![field])) {
        card.shown = now;
        return offerSave(card, line(LISTING_TEXT_CHANGED, 'alert'));
      }
    } catch (error) {
      if (error instanceof ManifestNotJson) return close(card, LISTING_TEXT_NOT_JSON);
      return offerSave(card, line(LISTING_TEXT_FAILED, 'alert'));
    }
    try {
      await deps.files.write(card.offer.app, withListingText(text, card.offer.changes));
    } catch {
      return offerSave(card, line(LISTING_TEXT_FAILED, 'alert'));
    }
    card.phase = 'done';
    // Read again: a submit may have been sent since the card loaded.
    if (deps.versionInReview)
      card.inReview = await deps.versionInReview(card.offer.app).catch(() => card.inReview);
    show(card, line(card.inReview ? LISTING_TEXT_DONE_IN_REVIEW : LISTING_TEXT_DONE, 'status'));
    try {
      deps.onSaved?.(card.offer.app, { versionInReview: card.inReview });
    } catch {
      // The file is written; the hook is best effort, and the card says it is saved.
    }
    tellAssistant(deps.tell, listingTextSavedMessage(card.inReview));
  };

  const cardFor = (offer: ListingTextOffer) => {
    let card = cards.get(offer.listingText);
    if (card) return card;
    const el = document.createElement('div');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', listingTextTitle(offer.app));
    el.style.cssText = CARD_STYLE;
    card = { el, offer, phase: 'waiting', shown: null, inReview: null };
    cards.set(offer.listingText, card);
    if (live.has(offer.listingText)) void load(card);
    else show(card, line(LISTING_TEXT_NOT_LIVE));
    return card;
  };

  return {
    render(call) {
      if (call.state !== 'done') return undefined;
      const offer = listingTextOfferOf({
        name: call.name,
        input: call.input,
        output: call.output,
        isError: false,
      });
      return offer ? cardFor(offer).el : undefined;
    },
    onToolResult(result) {
      const offer = listingTextOfferOf(result);
      if (!offer) return;
      live.add(offer.listingText);
      const card = cards.get(offer.listingText);
      if (card?.phase === 'waiting') void load(card);
    },
  };
}

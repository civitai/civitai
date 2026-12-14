import type { ChatToolCall, ChatToolResult } from '@civitai/components-chat/civitai-chat';
import {
  listingCardOf,
  listingPieces,
  listingSubmitBlockers,
  listingStillNeeds,
  type AssistantListing,
  type AssistantListingStatus,
  type ListingPieceKey,
} from '@civitai/app-assistant';
import type { ListingProblemCode } from '@civitai/app-assistant';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { getListingDetailHref } from '~/components/Apps/appListingCardView';
import { listingEditHref } from '~/components/Apps/appListingEditorTabs';
import {
  BUTTON_STYLE,
  CARD_STYLE,
  line,
  tellAssistant,
} from '~/components/Apps/AppAssistant/assistantCards';

/**
 * The store listing card in App Assistant's chat: the listing's status, and each of its pieces
 * present or missing, DRAWN BY THE PAGE from civitai's read (`listing-state.ts`), never from what
 * the assistant wrote. A user was told a cover was "offered, not made" after it had been put on the
 * listing; the card shows what Civitai has, whatever the reply says.
 *
 * One card per `show_listing` call (and the checklist on report_ready's card and Submit for
 * review's). Each card is read again ONCE as it is first drawn on this page load (a reopened chat
 * never shows a stale "In review"), and every card of an app is redrawn when a later read of it
 * arrives. Nothing polls.
 */

export const LISTING_STATUS_LABEL: Readonly<Record<AssistantListingStatus, string>> = {
  draft: 'Draft',
  in_review: 'In review',
  approved: 'Approved',
  rejected: 'Rejected',
  removed: 'Unpublished',
};

/**
 * Where the card's link goes: the public store page once approved; otherwise the owner's listing
 * page. A listing that is not approved is not served on the store page (`getListingDetail` is
 * approved-only and 404s a draft), so its owner sees it, and edits its media, on the listing page.
 */
export function listingCardHref(listing: Pick<AssistantListing, 'app' | 'listingId' | 'status'>) {
  return listing.status === 'approved'
    ? getListingDetailHref(listing.app)
    : listingEditHref(listing.listingId);
}

export const LISTING_LINK_TEXT: Readonly<Record<'approved' | 'other', string>> = {
  approved: 'Open in the App Store',
  other: 'Open your listing',
};

/** What a press on "Next" asks App Assistant, as the user, for each missing piece. */
export const NEXT_PIECE_MESSAGE: Readonly<Record<ListingPieceKey, string>> = {
  icon: 'Add an icon to my store listing.',
  cover: 'Make a cover image for my store listing.',
  description: 'Write a description for my store listing.',
  tagline: 'Write a tagline for my store listing.',
  category: 'Pick a category for my store listing.',
  screenshots: 'Add screenshots to my store listing.',
  issueTracker: 'Add an issue tracker link to my store listing.',
};

const PIECE_OF_CODE = new Map<ListingProblemCode, ListingPieceKey>([
  ['missing-icon', 'icon'],
  ['missing-cover', 'cover'],
  ['empty-description', 'description'],
  ['empty-tagline', 'tagline'],
  ['empty-category', 'category'],
  ['no-screenshots', 'screenshots'],
  ['no-issue-tracker', 'issueTracker'],
]);

export const BLOCKED_MEDIA_LINE =
  '✗ An image on your listing was blocked by the scan: replace it on your listing page.';

/** The next piece the user can ask App Assistant for, in the listing's order; null when none. */
export function nextListingPiece(listing: AssistantListing): ListingPieceKey | null {
  for (const code of listingStillNeeds(listing)) {
    const piece = PIECE_OF_CODE.get(code);
    if (piece) return piece;
  }
  return null;
}

/** The checklist: one row per piece, ticked or not, and any blocked image. */
export function listingChecklist(listing: AssistantListing): HTMLElement {
  const box = document.createElement('div');
  box.setAttribute('data-testid', 'app-assistant-listing-checklist');
  const list = document.createElement('ul');
  list.style.cssText = 'list-style:none;margin:4px 0 0;padding:0';
  for (const piece of listingPieces(listing)) {
    const row = document.createElement('li');
    row.setAttribute('data-piece', piece.key);
    row.setAttribute('data-present', String(piece.present));
    row.textContent = `${piece.present ? '✓' : '✗'} ${piece.label}${
      piece.present ? '' : piece.required ? ' (required)' : ' (optional)'
    }`;
    list.append(row);
  }
  box.append(list);
  if (listingSubmitBlockers(listing).includes('blocked-media'))
    box.append(line(BLOCKED_MEDIA_LINE, 'alert'));
  return box;
}

function image(src: string, width: number, style: string): HTMLImageElement {
  const img = document.createElement('img');
  img.src = getEdgeUrl(src, { width });
  img.alt = '';
  img.style.cssText = style;
  return img;
}

export interface ListingCardDeps {
  /** civitai's read of the user's own listing for `app` now (no draft made); null when none. */
  refresh(app: string): Promise<AssistantListing | null>;
  /** The app open now: only its card offers the next piece. */
  openApp(): string | null;
  /** Sends a chat message as the user (the next piece's ask). */
  tell?(text: string): void;
}

export interface ListingCards {
  /** The card for a `show_listing` call; the default card for one that read nothing. */
  render(call: ChatToolCall): HTMLElement | undefined;
  /** A listing card for `listing`, kept up to date like the others (report_ready's, a sent submit's). */
  cardFor(listing: AssistantListing): HTMLElement;
  /** A live card for `app` whose listing is read now: a sent submit's. */
  cardForApp(app: string): HTMLElement;
  /** Every finished call: a newer read of an app's listing redraws each of its cards. */
  onToolResult(result: ChatToolResult): void;
}

export function createListingCards({ refresh, openApp, tell }: ListingCardDeps): ListingCards {
  /** Every card drawn, by app, so a newer read redraws them all. */
  const cards = new Map<string, Set<HTMLElement>>();
  const latest = new Map<string, AssistantListing>();
  /** One read per app per page load, shared by every card of it. */
  const refreshed = new Map<string, Promise<void>>();
  // The chat draws a call again on every change, with the same output: one element per output.
  const byOutput = new WeakMap<object, HTMLElement>();

  const draw = (el: HTMLElement, listing: AssistantListing) => {
    const children: HTMLElement[] = [];
    if (listing.coverImage)
      children.push(
        image(
          listing.coverImage,
          450,
          'display:block;width:100%;max-height:120px;object-fit:cover;border-radius:6px'
        )
      );
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:8px;margin-top:6px';
    if (listing.iconImage)
      head.append(image(listing.iconImage, 64, 'width:32px;height:32px;border-radius:6px'));
    const name = document.createElement('div');
    name.textContent = listing.name;
    name.style.fontWeight = '600';
    const status = document.createElement('span');
    status.setAttribute('data-testid', 'app-assistant-listing-status');
    status.setAttribute('data-status', listing.status);
    status.textContent = LISTING_STATUS_LABEL[listing.status];
    status.style.cssText =
      'margin-left:auto;padding:0 8px;border-radius:10px;font-size:12px;border:1px solid var(--civitai-color-border, #8884)';
    head.append(name, status);
    children.push(head);
    if (listing.tagline) children.push(line(listing.tagline));
    children.push(listingChecklist(listing));
    const link = document.createElement('a');
    link.setAttribute('data-testid', 'app-assistant-listing-link');
    link.href = listingCardHref(listing);
    link.textContent =
      listing.status === 'approved' ? LISTING_LINK_TEXT.approved : LISTING_LINK_TEXT.other;
    link.style.cssText = 'display:inline-block;margin-top:6px';
    children.push(link);
    // The next piece, in order, as one press: never while it waits for a moderator.
    const next = nextListingPiece(listing);
    if (next && tell && listing.status !== 'in_review' && openApp() === listing.app) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('data-testid', 'app-assistant-listing-next');
      button.textContent = `Next: ${listingPieces(listing).find((p) => p.key === next)!.label}`;
      button.style.cssText = `${BUTTON_STYLE};display:block`;
      button.addEventListener('click', () => {
        if (button.disabled) return;
        button.disabled = true;
        tellAssistant(tell, NEXT_PIECE_MESSAGE[next]);
      });
      children.push(button);
    }
    el.replaceChildren(...children);
  };

  const update = (listing: AssistantListing) => {
    latest.set(listing.app, listing);
    for (const el of cards.get(listing.app) ?? []) draw(el, listing);
  };

  const readOnce = (app: string) => {
    if (refreshed.has(app)) return;
    refreshed.set(
      app,
      refresh(app).then(
        (listing) => {
          if (listing && listing.app === app) update(listing);
        },
        () => undefined
      )
    );
  };

  const newCard = (app: string) => {
    const el = document.createElement('div');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'Store listing');
    el.setAttribute('data-testid', 'app-assistant-listing-card');
    el.style.cssText = CARD_STYLE;
    let set = cards.get(app);
    if (!set) cards.set(app, (set = new Set()));
    set.add(el);
    return el;
  };

  const cardFor = (listing: AssistantListing) => {
    const el = newCard(listing.app);
    // A newer read of this app on this page load wins over what the call carried.
    draw(el, latest.get(listing.app) ?? listing);
    readOnce(listing.app);
    return el;
  };

  return {
    render(call) {
      if (call.state !== 'done') return undefined;
      const listing = listingCardOf({
        name: call.name,
        output: call.output,
        isError: false,
      });
      if (!listing) return undefined;
      const key = call.output as object;
      let el = byOutput.get(key);
      if (!el) byOutput.set(key, (el = cardFor(listing)));
      return el;
    },
    cardFor,
    cardForApp(app) {
      const el = newCard(app);
      el.append(line('Reading your store listing…', 'status'));
      const known = latest.get(app);
      if (known) draw(el, known);
      // A sent submit changed the listing's status: read it now, not the page load's read.
      refresh(app).then(
        (listing) => {
          if (listing && listing.app === app) update(listing);
        },
        () => undefined
      );
      return el;
    },
    onToolResult(result) {
      const listing = listingCardOf(result);
      if (listing) update(listing);
    },
  };
}

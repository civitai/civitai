import type { ChatToolCall, ChatToolResult } from '@civitai/components-chat/civitai-chat';
import { sourcePublishOfferOf, type SourcePublishOffer } from '@civitai/app-assistant';
import { BUTTON_STYLE, CARD_STYLE, line } from '~/components/Apps/AppAssistant/assistantCards';

/**
 * The card a `publish_app_source` offer shows, on the page whichever side ran the reply. Only the
 * user's press on it makes the app's source public (or private), as them; the assistant cannot.
 */

/** What a press does: `appListings.setSourcePublic` for the user's own listing of `app`. */
export type SetSourcePublic = (input: {
  app: string;
  public: boolean;
}) => Promise<{ public: boolean; url: string | null }>;

export const sourceCardTitle = (makePublic: boolean) =>
  makePublic ? 'Make the source public' : 'Make the source private';
export const sourceWhatText = (app: string, makePublic: boolean) =>
  makePublic
    ? `Anyone who can see ${app} in the store will be able to read its code on Civitai, as it is now, and its store listing will link it as its Source. Who can change it stays the same. Civitai checks its history for secrets first.`
    : `The source code of ${app} becomes private again, and its store listing stops linking it.`;
export const sourceButtonText = (makePublic: boolean) =>
  makePublic ? 'Make it public' : 'Make it private';
export const sourceDoneText = (result: { public: boolean; url: string | null }) =>
  result.public && result.url
    ? `The source is public on Civitai: ${result.url}`
    : 'The source is private again.';
export const SOURCE_OFFER_NOT_LIVE =
  'This offer is from an earlier visit. Ask App Assistant again to change who can read the source.';
export const SOURCE_FAILED_TEXT = 'Could not change it just now. Press the button to try again.';

export interface SourcePublishCards {
  /** The card for a `publish_app_source` call; the default card for one that offered nothing. */
  render(call: ChatToolCall): HTMLElement | undefined;
  /** Every finished call, as the page hears of it: an offer heard here gets a button. */
  onToolResult(result: ChatToolResult): void;
}

type Phase = 'waiting' | 'ready' | 'sending' | 'done';

interface Card {
  el: HTMLElement;
  offer: SourcePublishOffer;
  phase: Phase;
}

/** Civitai's own words for a refusal (the secret scan's findings), or the generic retry note. */
function refusalText(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message;
  const code = (error as { data?: { code?: unknown } } | null)?.data?.code;
  return typeof message === 'string' &&
    message &&
    (code === 'PRECONDITION_FAILED' || code === 'FORBIDDEN' || code === 'NOT_FOUND')
    ? message
    : SOURCE_FAILED_TEXT;
}

export function createSourcePublishCards({
  setPublic,
}: {
  setPublic: SetSourcePublic;
}): SourcePublishCards {
  const cards = new Map<string, Card>();
  const live = new Set<string>();

  const show = (card: Card, ...children: HTMLElement[]) => {
    const title = document.createElement('div');
    title.textContent = sourceCardTitle(card.offer.public);
    title.style.fontWeight = '600';
    const what = line(sourceWhatText(card.offer.app, card.offer.public));
    what.setAttribute('data-testid', 'app-assistant-source-publish-what');
    card.el.replaceChildren(title, what, ...children);
  };

  const offerButton = (card: Card, ...notes: HTMLElement[]) => {
    card.phase = 'ready';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = sourceButtonText(card.offer.public);
    button.style.cssText = BUTTON_STYLE;
    button.addEventListener('click', () => void press(card, button));
    show(card, ...notes, button);
  };

  const press = async (card: Card, button: HTMLButtonElement) => {
    if (card.phase !== 'ready') return;
    card.phase = 'sending';
    button.disabled = true;
    button.textContent = 'Saving…';
    try {
      const result = await setPublic({ app: card.offer.app, public: card.offer.public });
      card.phase = 'done';
      show(card, line(sourceDoneText(result), 'status'));
    } catch (error) {
      offerButton(card, line(refusalText(error), 'alert'));
    }
  };

  const cardFor = (offer: SourcePublishOffer) => {
    let card = cards.get(offer.sourcePublish);
    if (card) return card;
    const el = document.createElement('div');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', sourceCardTitle(offer.public));
    el.style.cssText = CARD_STYLE;
    card = { el, offer, phase: 'waiting' };
    cards.set(offer.sourcePublish, card);
    if (live.has(offer.sourcePublish)) offerButton(card);
    else show(card, line(SOURCE_OFFER_NOT_LIVE));
    return card;
  };

  return {
    render(call) {
      if (call.state !== 'done') return undefined;
      const offer = sourcePublishOfferOf({
        name: call.name,
        input: call.input,
        output: call.output,
        isError: false,
      });
      return offer ? cardFor(offer).el : undefined;
    },
    onToolResult(result) {
      const offer = sourcePublishOfferOf(result);
      if (!offer) return;
      live.add(offer.sourcePublish);
      const card = cards.get(offer.sourcePublish);
      if (card?.phase === 'waiting') offerButton(card);
    },
  };
}

import type { ChatToolCall, ChatToolResult } from '@civitai/components-chat/civitai-chat';
import {
  IconPriceRoseError,
  coverErrorMessage,
  iconOfferOf,
  screenshotOfferOf,
  type CaptureOutcome,
  type CapturedScreenshot,
  type IconOffer,
  type ScreenshotOffer,
} from '@civitai/app-assistant';
import {
  BUTTON_STYLE,
  CARD_STYLE,
  SECONDARY_STYLE,
  line,
  tellAssistant,
} from '~/components/Apps/AppAssistant/assistantCards';

/**
 * The cards `capture_app_screenshots` and `set_app_icon` offers show (the rule:
 * `@civitai/app-assistant`'s `listing-media.ts`). Same plumbing as the cover card
 * (`assistantCover.ts`): only an offer this page heard of live gets a capture, a crop or a button;
 * one shown again from a saved chat says to ask again. A press runs once.
 */

// ---------------------------------------------------------------------------------------------
// Screenshots

export const SCREENSHOTS_CARD_TITLE = 'Store screenshots';
export const capturingText = (count: number) =>
  `Capturing ${count} view${count === 1 ? '' : 's'} of your app…`;
export const keepHint = (room: number) =>
  `Pick the ones to add to your listing (at most ${room}). Only the ones you keep are uploaded.`;
export const addButtonText = (count: number) =>
  count === 0 ? 'Pick a screenshot to add' : `Add ${count} screenshot${count === 1 ? '' : 's'}`;
export const SCREENSHOTS_DECLINED =
  'No screenshots were added. Ask App Assistant again whenever you want some.';
export const SCREENSHOTS_ADDING = 'Adding your screenshots…';
export const SCREENSHOTS_OFFER_NOT_LIVE =
  'This offer is from an earlier visit. Ask App Assistant again for screenshots.';
export const nothingCaptured = (failures: string[]) =>
  `Nothing could be captured. ${failures.join(
    ' '
  )} Ask App Assistant to check the preview, then ask for screenshots again.`;
export const openAppToCapture = (app: string) =>
  `Open ${app} to capture it, then ask App Assistant for screenshots again.`;
export const DECLINE_TEXT = 'Not now';
/** What the page says in the chat, as the user, once a press added screenshots: the next step follows. */
export const screenshotsAddedChatMessage = (count: number) =>
  `I added ${count} screenshot${count === 1 ? '' : 's'} to the store listing.`;

/** Captures an offer's views from the open app (`captureOfferedScreenshots` on the page's deps). */
export type CaptureOffered = (
  offer: ScreenshotOffer,
  signal: AbortSignal
) => Promise<CaptureOutcome>;
/** Uploads and adds the kept screenshots (`addKeptScreenshots`); what the user is told. */
export type KeepScreenshots = (
  offer: ScreenshotOffer,
  kept: CapturedScreenshot[],
  signal: AbortSignal
) => Promise<string>;

export interface MediaCards {
  render(call: ChatToolCall): HTMLElement | undefined;
  onToolResult(result: ChatToolResult): void;
}

type ShotPhase = 'waiting' | 'capturing' | 'ready' | 'adding' | 'done';

interface ShotCard {
  el: HTMLElement;
  offer: ScreenshotOffer;
  phase: ShotPhase;
  shots: CapturedScreenshot[];
  kept: Set<number>;
}

const OFFER_BUTTON_STYLE = `${BUTTON_STYLE};margin-right:8px`;
const GRID_STYLE = 'display:flex;flex-wrap:wrap;gap:8px;margin-top:8px';
const SHOT_STYLE = 'display:flex;flex-direction:column;gap:4px;margin:0;max-width:220px';
const IMG_STYLE =
  'display:block;max-width:220px;max-height:180px;border-radius:6px;border:1px solid var(--civitai-color-border, #8884)';

function title(text: string) {
  const el = document.createElement('div');
  el.textContent = text;
  el.style.fontWeight = '600';
  return el;
}

function button(text: string, style: string, onClick: () => void) {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = text;
  el.style.cssText = style;
  el.addEventListener('click', onClick);
  return el;
}

/** Aborts `stop` if the page is left mid-press; asks before unload when `ask` (a paid run). */
function guardPress(stop: AbortController, ask: boolean) {
  const leave = () => stop.abort();
  const prompt = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = '';
  };
  window.addEventListener('pagehide', leave, { once: true });
  if (ask) window.addEventListener('beforeunload', prompt);
  return () => {
    window.removeEventListener('pagehide', leave);
    window.removeEventListener('beforeunload', prompt);
  };
}

/**
 * The screenshot cards. A live offer is captured once, as it arrives, from the open app's running
 * dev server; the user ticks the captures to keep (at most the listing's room), and only the press
 * uploads, and only those. Leaving mid-press stops before the next upload.
 */
export function createScreenshotCards({
  capture,
  keep,
  currentApp,
  tell,
}: {
  capture: CaptureOffered;
  keep: KeepScreenshots;
  /** The app open now: only its sandbox can be captured. */
  currentApp: () => string | null;
  /** Sends a chat message as the user: told {@link screenshotsAddedChatMessage} once a press added them. */
  tell?: (text: string) => void;
}): MediaCards {
  const cards = new Map<string, ShotCard>();
  const live = new Set<string>();

  const show = (card: ShotCard, ...children: HTMLElement[]) =>
    card.el.replaceChildren(title(SCREENSHOTS_CARD_TITLE), ...children);

  const done = (card: ShotCard, text: string, role: 'status' | 'alert') => {
    card.phase = 'done';
    show(card, line(text, role));
  };

  const showPicker = (card: ShotCard, failures: string[]) => {
    card.phase = 'ready';
    const add = button('', OFFER_BUTTON_STYLE, () => void press(card));
    add.setAttribute('data-testid', 'app-assistant-screenshots-add');
    const sync = () => {
      add.textContent = addButtonText(card.kept.size);
      add.disabled = card.kept.size === 0;
    };
    const grid = document.createElement('div');
    grid.style.cssText = GRID_STYLE;
    card.shots.forEach((shot, index) => {
      const figure = document.createElement('label');
      figure.style.cssText = SHOT_STYLE;
      const img = document.createElement('img');
      img.src = `data:${shot.mimeType};base64,${shot.data}`;
      img.alt = `${shot.view.label}${shot.form === 'phone' ? ' (phone)' : ''}`;
      img.style.cssText = IMG_STYLE;
      const pick = document.createElement('input');
      pick.type = 'checkbox';
      pick.checked = card.kept.has(index);
      pick.setAttribute('data-testid', `app-assistant-screenshot-keep-${index}`);
      pick.addEventListener('change', () => {
        if (card.phase !== 'ready') return;
        if (pick.checked && card.kept.size >= card.offer.room) {
          // The listing has room for no more: the tick does not hold.
          pick.checked = false;
          return;
        }
        if (pick.checked) card.kept.add(index);
        else card.kept.delete(index);
        sync();
      });
      const caption = document.createElement('span');
      caption.textContent = `${img.alt} · ${shot.width}×${shot.height}`;
      const row = document.createElement('span');
      row.append(pick, caption);
      figure.append(img, row);
      grid.append(figure);
    });
    const no = button(DECLINE_TEXT, SECONDARY_STYLE, () => {
      if (card.phase !== 'ready') return;
      done(card, SCREENSHOTS_DECLINED, 'status');
    });
    sync();
    show(
      card,
      line(keepHint(card.offer.room)),
      grid,
      ...failures.map((f) => line(f, 'alert')),
      add,
      no
    );
  };

  const start = async (card: ShotCard) => {
    if (card.phase !== 'waiting') return;
    if (currentApp() !== card.offer.app)
      return done(card, openAppToCapture(card.offer.app), 'alert');
    card.phase = 'capturing';
    show(card, line(capturingText(card.offer.views.length), 'status'));
    let outcome: CaptureOutcome;
    try {
      outcome = await capture(card.offer, new AbortController().signal);
    } catch (error) {
      return done(card, nothingCaptured([coverErrorMessage(error)]), 'alert');
    }
    if (outcome.shots.length === 0) return done(card, nothingCaptured(outcome.failures), 'alert');
    card.shots = outcome.shots;
    // Kept by default: the first ones, as many as the listing takes.
    card.kept = new Set(outcome.shots.slice(0, card.offer.room).map((_, i) => i));
    showPicker(card, outcome.failures);
  };

  const press = async (card: ShotCard) => {
    // Once: a second click, or a click on a card already used, starts nothing.
    if (card.phase !== 'ready' || card.kept.size === 0) return;
    card.phase = 'adding';
    const kept = card.shots.filter((_, i) => card.kept.has(i));
    show(card, line(SCREENSHOTS_ADDING, 'status'));
    const stop = new AbortController();
    const release = guardPress(stop, false);
    let said: string;
    try {
      said = await keep(card.offer, kept, stop.signal);
    } catch (error) {
      return done(card, coverErrorMessage(error), 'alert');
    } finally {
      release();
    }
    done(card, said, 'status');
    tellAssistant(tell, screenshotsAddedChatMessage(kept.length));
  };

  const cardFor = (offer: ScreenshotOffer) => {
    let card = cards.get(offer.screenshotOffer);
    if (card) return card;
    const el = document.createElement('div');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', SCREENSHOTS_CARD_TITLE);
    el.setAttribute('data-testid', 'app-assistant-screenshots-card');
    el.style.cssText = CARD_STYLE;
    card = { el, offer, phase: 'waiting', shots: [], kept: new Set() };
    cards.set(offer.screenshotOffer, card);
    if (live.has(offer.screenshotOffer)) void start(card);
    else show(card, line(SCREENSHOTS_OFFER_NOT_LIVE));
    return card;
  };

  return {
    render(call) {
      if (call.state !== 'done') return undefined;
      const offer = screenshotOfferOf({
        name: call.name,
        input: call.input,
        output: call.output,
        isError: false,
      });
      return offer ? cardFor(offer).el : undefined;
    },
    onToolResult(result) {
      const offer = screenshotOfferOf(result);
      if (!offer) return;
      live.add(offer.screenshotOffer);
      const card = cards.get(offer.screenshotOffer);
      if (card?.phase === 'waiting') void start(card);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Icon

export const ICON_CARD_TITLE = 'Store icon';
export const ICON_CROP_QUESTION = 'Use this square from your cover as the app’s icon? It is free.';
export const ICON_CROP_BUTTON = 'Use as icon';
export const ICON_CROPPING = 'Cropping your cover…';
export const iconGenerateQuestion = (offer: { app: string; buzz: number }) =>
  `Generate an icon for ${offer.app} for ~${offer.buzz} Buzz?`;
export const iconPromptText = (prompt: string) => `It shows: “${prompt}”`;
export const iconGenerateButton = (buzz: number) => `Generate icon (~${buzz} Buzz)`;
export const ICON_DECLINED = 'No icon was set. Ask App Assistant again whenever you want one.';
export const ICON_SETTING = 'Setting your icon…';
export const ICON_MAKING = 'Generating your icon…';
/** What the page says in the chat, as the user, once a press set the icon. */
export const ICON_SET_CHAT_MESSAGE = 'I set the new icon on the store listing.';
export const ICON_OFFER_NOT_LIVE =
  'This offer is from an earlier visit. Ask App Assistant again for an icon.';

/** The square the card shows (a crop of the cover, made on the page): the exact image a press sets. */
export interface IconCrop {
  file: File;
  /** An object URL of `file`, for the card's preview. */
  url: string;
}
export type CropOffered = (
  offer: IconOffer & { source: 'cover' },
  signal: AbortSignal
) => Promise<IconCrop>;
export type SetCropped = (
  offer: IconOffer & { source: 'cover' },
  file: File,
  signal: AbortSignal
) => Promise<string>;
export type MakeIcon = (
  offer: IconOffer & { source: 'generate' },
  signal: AbortSignal
) => Promise<string>;

type IconPhase = 'waiting' | 'preparing' | 'ready' | 'making' | 'done';

interface IconCard {
  el: HTMLElement;
  offer: IconOffer;
  phase: IconPhase;
  crop: IconCrop | null;
}

/**
 * The icon cards. A crop offer shows the square cut from the cover as it arrives, and its press sets
 * exactly that image (free). A generate offer shows its price, and only its press generates (on the
 * user's Buzz) and sets it; a higher price at the press makes nothing and asks again at that price.
 */
export function createIconCards({
  crop,
  setCropped,
  make,
  tell,
}: {
  crop: CropOffered;
  setCropped: SetCropped;
  make: MakeIcon;
  /** Sends a chat message as the user: told {@link ICON_SET_CHAT_MESSAGE} once a press set the icon. */
  tell?: (text: string) => void;
}): MediaCards {
  const cards = new Map<string, IconCard>();
  const live = new Set<string>();

  const show = (card: IconCard, ...children: HTMLElement[]) =>
    card.el.replaceChildren(title(ICON_CARD_TITLE), ...children);
  const done = (card: IconCard, text: string, role: 'status' | 'alert') => {
    card.phase = 'done';
    // The crop's preview is no longer shown: its object URL goes.
    if (card.crop?.url.startsWith('blob:')) URL.revokeObjectURL(card.crop.url);
    show(card, line(text, role));
  };
  const decline = (card: IconCard) => {
    if (card.phase !== 'ready') return;
    done(card, ICON_DECLINED, 'status');
  };

  const offerButtons = (card: IconCard, notice?: string) => {
    card.phase = 'ready';
    const offer = card.offer;
    const no = button(DECLINE_TEXT, SECONDARY_STYLE, () => decline(card));
    if (offer.source === 'cover') {
      const img = document.createElement('img');
      img.src = card.crop?.url ?? '';
      img.alt = 'Icon cropped from your cover';
      img.style.cssText = `${IMG_STYLE};width:128px;height:128px`;
      const yes = button(ICON_CROP_BUTTON, OFFER_BUTTON_STYLE, () => void press(card));
      yes.setAttribute('data-testid', 'app-assistant-icon-use');
      show(card, line(ICON_CROP_QUESTION), img, yes, no);
      return;
    }
    const prompt = line(iconPromptText(offer.prompt));
    prompt.style.opacity = '0.8';
    const yes = button(iconGenerateButton(offer.buzz), OFFER_BUTTON_STYLE, () => void press(card));
    yes.setAttribute('data-testid', 'app-assistant-icon-generate');
    show(
      card,
      line(iconGenerateQuestion(offer)),
      prompt,
      ...(notice ? [line(notice, 'alert')] : []),
      yes,
      no
    );
  };

  const start = async (card: IconCard) => {
    if (card.phase !== 'waiting') return;
    const offer = card.offer;
    if (offer.source === 'generate') return offerButtons(card);
    card.phase = 'preparing';
    show(card, line(ICON_CROPPING, 'status'));
    try {
      card.crop = await crop(offer, new AbortController().signal);
    } catch (error) {
      return done(card, coverErrorMessage(error), 'alert');
    }
    offerButtons(card);
  };

  const press = async (card: IconCard) => {
    if (card.phase !== 'ready') return;
    card.phase = 'making';
    const offer = card.offer;
    const paid = offer.source === 'generate';
    show(card, line(paid ? ICON_MAKING : ICON_SETTING, 'status'));
    const stop = new AbortController();
    const release = guardPress(stop, paid);
    try {
      const said =
        offer.source === 'generate'
          ? await make(offer, stop.signal)
          : await setCropped(offer, card.crop!.file, stop.signal);
      done(card, said, 'status');
      tellAssistant(tell, ICON_SET_CHAT_MESSAGE);
    } catch (error) {
      if (error instanceof IconPriceRoseError && offer.source === 'generate') {
        // Nothing was generated. Offered again at the new price, which only a press accepts.
        card.offer = { ...offer, buzz: error.buzz };
        return offerButtons(card, coverErrorMessage(error));
      }
      done(card, coverErrorMessage(error), 'alert');
    } finally {
      release();
    }
  };

  const cardFor = (offer: IconOffer) => {
    let card = cards.get(offer.iconOffer);
    if (card) return card;
    const el = document.createElement('div');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', ICON_CARD_TITLE);
    el.setAttribute('data-testid', 'app-assistant-icon-card');
    el.style.cssText = CARD_STYLE;
    card = { el, offer, phase: 'waiting', crop: null };
    cards.set(offer.iconOffer, card);
    if (live.has(offer.iconOffer)) void start(card);
    else show(card, line(ICON_OFFER_NOT_LIVE));
    return card;
  };

  return {
    render(call) {
      if (call.state !== 'done') return undefined;
      const offer = iconOfferOf({
        name: call.name,
        input: call.input,
        output: call.output,
        isError: false,
      });
      return offer ? cardFor(offer).el : undefined;
    },
    onToolResult(result) {
      const offer = iconOfferOf(result);
      if (!offer) return;
      live.add(offer.iconOffer);
      const card = cards.get(offer.iconOffer);
      if (card?.phase === 'waiting') void start(card);
    },
  };
}

import type {
  ChatTool,
  ChatToolCall,
  ChatToolGate,
  ChatToolResult,
} from '@civitai/components-chat/civitai-chat';
import {
  CAPTURE_APP_SCREENSHOTS,
  CREATE_APP,
  SET_APP_ICON,
  WAKE_APP,
  GENERATE_APP_COVER,
  PUBLISH_APP_SOURCE,
  UPDATE_LISTING_TEXT,
  REPORT_READY,
  SET_FEEDBACK_STATUS,
  SET_CHECKLIST,
  SHOW_LISTING,
  SUBMIT_FOR_REVIEW,
  USE_OPEN_APP,
  addKeptScreenshots,
  createShowListingTool,
  captureOfferedScreenshots,
  createCoverArt,
  createFeedbackTools,
  createListingMediaTools,
  makeOfferedIcon,
  setCroppedIcon,
  createGateCore,
  createSourcePublishTools,
  createListingTextTools,
  listingStatusFrom,
  makeOfferedCover,
  normalizeChecklist,
  unconfiguredFeedbackSource,
  type AppFeedbackSource,
  type AssistantListing,
  type AssistantListingDeps,
  type CaptureDeps,
  type CoverArtDeps,
  type CoverPressDeps,
  type IconPressDeps,
  type ListingMediaDeps,
  type ResubmitSource,
  type ScreenshotPressDeps,
} from '@civitai/app-assistant';
import { createCoverCards } from '~/components/Apps/AppAssistant/assistantCover';
import {
  createIconCards,
  createScreenshotCards,
  openAppToCapture,
} from '~/components/Apps/AppAssistant/assistantListingMedia';
import type { SetFeedbackStatus } from '~/components/Apps/AppAssistant/assistantFeedback';
import { createFeedbackStatusCards } from '~/components/Apps/AppAssistant/assistantFeedback';
import type { SetSourcePublic } from '~/components/Apps/AppAssistant/assistantSourcePublish';
import { createSourcePublishCards } from '~/components/Apps/AppAssistant/assistantSourcePublish';
import type { ListingTextCardDeps } from '~/components/Apps/AppAssistant/assistantListingText';
import { createListingTextCards } from '~/components/Apps/AppAssistant/assistantListingText';
import type { SubmitCardsDeps } from '~/components/Apps/AppAssistant/assistantSubmit';
import { createSubmitCards } from '~/components/Apps/AppAssistant/assistantSubmit';
import { createListingCards } from '~/components/Apps/AppAssistant/assistantListing';

// The gate's rules live in `@civitai/app-assistant`, so the server runner applies the same ones; the
// page adds what only it can do: the checklist, ready, Submit for review and feedback status cards.
export {
  APP_ASSISTANT_TURN_TOOL_CALL_LIMIT,
  REPORT_READY,
  SANDBOX_SERVER_ID,
  SET_CHECKLIST,
  SUBMIT_FOR_REVIEW,
  TURN_LIMIT_MESSAGE,
  TURN_LIMIT_REFUSAL,
  checkKindOf,
  exitCodeOf,
  normalizeChecklist,
  previewVerdictOf,
} from '@civitai/app-assistant';
export type { CheckKind, ChecklistItem, DataSource } from '@civitai/app-assistant';

export interface AssistantGate {
  /** Forget what was verified, e.g. when another sandbox opens. */
  reset(): void;
  /** The user sent a message or opened another chat: a Submit for review offer closes. */
  answered(): void;
  /** Another app opened: a Submit for review offer made for a different one closes. */
  appChanged(app: string | null): void;
  beforeToolCall: ChatToolGate;
  onToolResult(result: ChatToolResult): void;
  tools: Record<string, ChatTool>;
  /**
   * `tools` with `create_app` and `use_open_app` telling the gate what their saved calls chose as the
   * chat shows them (`chatId`, the open chat): a reloaded or reopened chat keeps the app it made or
   * chose. The page has no other view of a saved chat's calls.
   */
  restoringChoices(
    tools: Record<string, ChatTool>,
    chatId: () => string | null
  ): Record<string, ChatTool>;
}

/**
 * The page's own checks on the assistant's tool calls: a per-reply call limit, and a `report_ready`
 * that is refused until the tool results of this conversation show the app checked.
 */
export function createAssistantGate({
  refuse,
  onReply,
  currentApp,
  submit,
  openApp,
  feedback,
  cover,
  listingMedia,
  sourcePublish,
  listingText,
  tell,
  onAppChanged,
  resubmit,
  listing,
}: {
  /** The page's own refusal for a call, if any; counted against the per-reply limit like any call. */
  refuse?: (name: string) => string | null;
  /** Told when a new reply makes its first tool call, before that call's refusal is asked. */
  onReply?: () => void;
  /** The app open now; a Submit for review offer belongs to the app it was made for. */
  currentApp?: () => string | null;
  /** What the Submit for review button does; without it, a submit_for_review call shows no button. */
  submit?: SubmitCardsDeps;
  /** The open app's key: a chat may change it only once it made or chose it (`createGateCore`). */
  openApp?: () => string | null;
  /**
   * The open app's feedback: where it is read (the page's own author reads, as the user), and what
   * a press on a status card does. Without it, no feedback tools.
   */
  feedback?: { source: AppFeedbackSource; setStatus: SetFeedbackStatus };
  /** The store cover: what its offer reads and what its card's press does. Without it, no tool. */
  cover?: { offer: Omit<CoverArtDeps, 'nextId'>; press: CoverPressDeps };
  /**
   * The store screenshots and icon: what their offers read, how a screenshot offer is captured, a
   * cover cropped, and what each card's press does. Without it, no `capture_app_screenshots` or
   * `set_app_icon`.
   */
  listingMedia?: {
    offer: Omit<ListingMediaDeps, 'nextId'>;
    capture: CaptureDeps;
    screenshots: ScreenshotPressDeps;
    icon: IconPressDeps<File>;
    cropCover(url: string, focus: number, signal?: AbortSignal): Promise<File>;
  };
  /** What a press on a "make the source public" card does. Without it, no `publish_app_source`. */
  sourcePublish?: { setPublic: SetSourcePublic };
  /**
   * What an "update the listing text" card reads and what its press writes (the open app's
   * block.manifest.json). Without it, no `update_listing_text`.
   */
  listingText?: ListingTextCardDeps;
  /**
   * Sends a chat message as the user. Once a press on a listing-text, screenshot or icon card did
   * what it offered, the card says so through it, and App Assistant replies with the next step.
   */
  tell?: (text: string) => void;
  /** Told after a call changed the open app's files (`createGateCore`): the source-repo save. */
  onAppChanged?: (app: string) => void;
  /**
   * The user's own version of the open app in review, and its block.manifest.json version: a
   * submit_for_review offer says it replaces that version, bumping a same version first.
   */
  resubmit?: ResubmitSource;
  /**
   * The open app's store listing, as civitai reads it (`listing-state.ts`): what report_ready (which
   * makes its draft), submit_for_review (refused while a required piece is missing) and
   * `show_listing` read, and what each listing card is read again from (`refresh`, no draft made).
   * Without it, no `show_listing` and no listing gate.
   */
  listing?: { deps: AssistantListingDeps; refresh(app: string): Promise<AssistantListing | null> };
} = {}): AssistantGate {
  const listingCards = listing
    ? createListingCards({ refresh: listing.refresh, openApp: () => openApp?.() ?? null, tell })
    : null;
  const submitCards = submit
    ? createSubmitCards({
        ...submit,
        ...(listingCards
          ? { listingCard: listingCards.cardFor, sentListingCard: listingCards.cardForApp }
          : {}),
      })
    : null;
  const feedbackCards = feedback ? createFeedbackStatusCards(feedback) : null;
  let feedbackOffers = 0;
  const feedbackPrefix = Math.random().toString(36).slice(2, 10);
  const feedbackSet = feedback
    ? createFeedbackTools({
        current: () => openApp?.() ?? null,
        source: feedback.source,
        nextId: () => `${feedbackPrefix}-feedback-${++feedbackOffers}`,
      })
    : null;
  const feedbackTools: Record<string, ChatTool> = feedbackSet?.tools ?? {};
  // In runner mode the runner's tool offers; this card (told by `onToolResult`) takes the press.
  let coverOffers = 0;
  const coverCards = cover
    ? createCoverCards({ make: (offer, signal) => makeOfferedCover(cover.press, offer, signal) })
    : null;
  const coverTool: ChatTool | null = cover
    ? createCoverArt({
        ...cover.offer,
        nextId: () => `${feedbackPrefix}-cover-${++coverOffers}`,
      })[GENERATE_APP_COVER]!
    : null;
  // Store screenshots and icon: offered by the tools (here or on the runner), done by the cards.
  let mediaOffers = 0;
  const screenshotCards = listingMedia
    ? createScreenshotCards({
        currentApp: () => openApp?.() ?? null,
        // Each capture reads the open app's sandbox: one that changed app before or during a
        // capture is not this offer's app, so what it gave is dropped (a failure line, no image).
        capture: (offer, signal) => {
          const stillOpen = () => {
            if ((openApp?.() ?? null) !== offer.app) throw new Error(openAppToCapture(offer.app));
          };
          const { check, responsive } = listingMedia.capture;
          return captureOfferedScreenshots(
            {
              check: async (args, s) => {
                stillOpen();
                const got = await check(args, s);
                stillOpen();
                return got;
              },
              responsive: async (s) => {
                stillOpen();
                const yes = await responsive(s);
                stillOpen();
                return yes;
              },
            },
            offer,
            signal
          );
        },
        keep: (offer, kept, signal) =>
          addKeptScreenshots(listingMedia.screenshots, offer, kept, signal),
        tell,
      })
    : null;
  const iconCards = listingMedia
    ? createIconCards({
        crop: async (offer, signal) => {
          const file = await listingMedia.cropCover(offer.coverUrl, offer.focus, signal);
          return { file, url: URL.createObjectURL(file) };
        },
        setCropped: (offer, file, signal) => setCroppedIcon(listingMedia.icon, offer, file, signal),
        make: (offer, signal) => makeOfferedIcon(listingMedia.icon, offer, signal),
        tell,
      })
    : null;
  const mediaTools = listingMedia
    ? createListingMediaTools({
        ...listingMedia.offer,
        nextId: () => `${feedbackPrefix}-media-${++mediaOffers}`,
      })
    : null;
  let sourceOffers = 0;
  const sourceCards = sourcePublish ? createSourcePublishCards(sourcePublish) : null;
  const sourceTool: ChatTool | null = sourcePublish
    ? createSourcePublishTools({
        current: () => openApp?.() ?? null,
        nextId: () => `${feedbackPrefix}-source-${++sourceOffers}`,
        // Offered only for an approved listing; without a feedback read, civitai's check decides.
        listingStatus: listingStatusFrom(feedback?.source ?? unconfiguredFeedbackSource),
      })[PUBLISH_APP_SOURCE]!
    : null;
  let listingTextOffers = 0;
  const listingTextCards = listingText ? createListingTextCards({ ...listingText, tell }) : null;
  const listingTextTool: ChatTool | null = listingText
    ? createListingTextTools({
        current: () => openApp?.() ?? null,
        nextId: () => `${feedbackPrefix}-listing-text-${++listingTextOffers}`,
      })[UPDATE_LISTING_TEXT]!
    : null;
  const core = createGateCore({
    refuse,
    onReply: () => {
      submitCards?.withdraw();
      // A status offer names only items read in this reply, as on the runner.
      feedbackSet?.newReply();
      onReply?.();
    },
    openApp,
    onAppChanged,
    ...(resubmit ? { resubmit } : {}),
    ...(listing ? { listing: listing.deps } : {}),
  });

  const set_checklist: ChatTool = { ...core.tools[SET_CHECKLIST], render: renderChecklist };

  // A passing report_ready made the listing's draft: its card carries the listing it read.
  const report_ready: ChatTool = {
    ...core.tools[REPORT_READY],
    render: listingCards
      ? (call) => {
          const card = renderReady(call);
          const listed = card ? listingCards.render(call) : undefined;
          if (card && listed) card.append(listed);
          return card;
        }
      : renderReady,
  };
  const show_listing: ChatTool | null = listing
    ? { ...createShowListingTool(listing.deps)[SHOW_LISTING]!, render: listingCards!.render }
    : null;
  const submit_for_review: ChatTool = {
    ...core.tools[SUBMIT_FOR_REVIEW],
    ...(submitCards ? { render: submitCards.render } : {}),
  };

  return {
    reset: core.reset,
    answered: () => submitCards?.withdraw(),
    appChanged: (app) => submitCards?.appChanged(app),
    beforeToolCall: core.beforeToolCall,
    onToolResult: (result) => {
      core.onToolResult(result);
      listingCards?.onToolResult(result);
      submitCards?.onToolResult(result, currentApp?.() ?? null);
      feedbackCards?.onToolResult(result);
      coverCards?.onToolResult(result);
      screenshotCards?.onToolResult(result);
      iconCards?.onToolResult(result);
      sourceCards?.onToolResult(result);
      listingTextCards?.onToolResult(result);
    },
    tools: {
      [SET_CHECKLIST]: set_checklist,
      [REPORT_READY]: report_ready,
      [SUBMIT_FOR_REVIEW]: submit_for_review,
      ...(show_listing ? { [SHOW_LISTING]: show_listing } : {}),
      ...feedbackTools,
      ...(feedbackCards
        ? {
            [SET_FEEDBACK_STATUS]: {
              ...feedbackTools[SET_FEEDBACK_STATUS]!,
              render: feedbackCards.render,
            },
          }
        : {}),
      ...(coverTool && coverCards
        ? { [GENERATE_APP_COVER]: { ...coverTool, render: coverCards.render } }
        : {}),
      ...(sourceTool && sourceCards
        ? { [PUBLISH_APP_SOURCE]: { ...sourceTool, render: sourceCards.render } }
        : {}),
      ...(mediaTools && screenshotCards && iconCards
        ? {
            [CAPTURE_APP_SCREENSHOTS]: {
              ...mediaTools[CAPTURE_APP_SCREENSHOTS]!,
              render: screenshotCards.render,
            },
            [SET_APP_ICON]: { ...mediaTools[SET_APP_ICON]!, render: iconCards.render },
          }
        : {}),
      ...(listingTextTool && listingTextCards
        ? { [UPDATE_LISTING_TEXT]: { ...listingTextTool, render: listingTextCards.render } }
        : {}),
    },
    restoringChoices: (tools, chatId) => {
      const out = { ...tools };
      for (const name of [CREATE_APP, USE_OPEN_APP, WAKE_APP]) {
        const tool = tools[name];
        if (!tool) continue;
        out[name] = {
          ...tool,
          render(call) {
            const id = chatId();
            if (id !== null && call.state === 'done')
              core.restoreChoice(id, {
                name: call.name,
                input: call.input,
                output: call.output,
                isError: false,
              });
            return tool.render?.(call);
          },
        };
      }
      return out;
    },
  };
}

/** The checklist card; the default card for input it cannot read. */
export function renderChecklist(call: ChatToolCall): HTMLElement | undefined {
  const items = normalizeChecklist((call.input as { items?: unknown } | null)?.items);
  if (!items) return undefined;
  const card = document.createElement('div');
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', 'Feature checklist');
  card.style.cssText =
    'border:1px solid var(--civitai-color-border, #8884);border-radius:8px;padding:8px 12px;margin:4px 0';
  const title = document.createElement('div');
  title.textContent = 'Feature checklist';
  title.style.fontWeight = '600';
  const list = document.createElement('ul');
  list.style.cssText = 'list-style:none;margin:4px 0 0;padding:0';
  for (const item of items) {
    const row = document.createElement('li');
    row.textContent = `${item.done ? '☑' : '☐'} ${item.label}`;
    list.append(row);
  }
  card.append(title, list);
  if ((call.input as { data?: unknown } | null)?.data === 'sample') {
    const note = document.createElement('div');
    note.textContent = CHECKLIST_SAMPLE_DATA_TEXT;
    note.style.cssText = 'margin-top:4px;font-weight:600';
    card.append(note);
  }
  return card;
}

/**
 * What a checklist that plans sample data tells the user. That checklist ends the reply, so the user's
 * answer is their agreement to it.
 */
export const CHECKLIST_SAMPLE_DATA_TEXT =
  '⚠ Sample data: this app will show made-up examples, not real Civitai data.';

/**
 * What a passing report_ready's card says was checked. `sandbox__preview_check` loads the app in a
 * headless browser in the sandbox (a stand-in for civitai.com), not the user's live preview.
 */
export const READY_CARD_TEXT =
  '✓ Checked: the app renders in a test browser, the tests and the typecheck pass, and every checklist item is done.';
/** Added to {@link READY_CARD_TEXT} when the app shows sample data. */
export const READY_CARD_SAMPLE_DATA_TEXT = ' ⚠ This app shows sample data, not real Civitai data.';

/** The card a passing report_ready shows: the user's sign that the checks ran. The default card otherwise. */
export function renderReady(call: ChatToolCall): HTMLElement | undefined {
  if (call.state !== 'done' || (call.output as { ready?: unknown } | null)?.ready !== true)
    return undefined;
  const card = document.createElement('div');
  card.setAttribute('role', 'status');
  card.style.cssText =
    'border:1px solid var(--civitai-color-border, #8884);border-radius:8px;padding:8px 12px;margin:4px 0';
  card.textContent =
    (call.output as { data?: unknown }).data === 'sample'
      ? READY_CARD_TEXT + READY_CARD_SAMPLE_DATA_TEXT
      : READY_CARD_TEXT;
  return card;
}

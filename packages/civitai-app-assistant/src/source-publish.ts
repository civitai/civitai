import type { AssistantTool, ToolResult } from './tool';

/**
 * An OFFER to make the open app's source public on Civitai (a read-only page of its code as it is
 * now, linked as the Source of its store listing) or private again. It changes nothing: the user
 * sees a card saying what it means, with a button, and only their press does it, as them
 * (`appListings.setSourcePublic`, which scans the files for secrets first).
 */
export const PUBLISH_APP_SOURCE = 'publish_app_source' as const;

export const NO_APP_FOR_SOURCE = 'No app is open, so there is no source to publish.';
/**
 * `public: true` for an app whose listing is not approved (a draft, one waiting for its first review,
 * or none yet). civitai refuses that publish too; this says so before the user sees a card.
 */
export const SOURCE_PUBLISH_AFTER_APPROVAL =
  'Making the source public becomes available once the app is approved. Do not offer it until then.';

/** Whether a listing in `status` may have its source made public: only an approved, live one. */
export const sourcePublishAllowed = (status: string | null): boolean => status === 'approved';

/** What a `publish_app_source` call returns; the page shows the card for it. */
export interface SourcePublishOffer {
  awaitsUser: true;
  /** This offer's id: the page shows a button only for an offer it heard of live. */
  sourcePublish: string;
  app: string;
  /** `true`: make it public; `false`: make it private again. */
  public: boolean;
  note: string;
}

/** The offer a finished call made, or null: refused, failed, a subagent's, or another tool. */
export function sourcePublishOfferOf({
  name,
  output,
  isError,
  refused,
  stopped,
  subagent,
}: ToolResult): SourcePublishOffer | null {
  if (name !== PUBLISH_APP_SOURCE || isError || refused !== undefined || stopped) return null;
  if (subagent !== undefined) return null;
  const offer = output as Partial<SourcePublishOffer> | null | undefined;
  if (offer?.awaitsUser !== true || typeof offer.sourcePublish !== 'string') return null;
  if (typeof offer.app !== 'string' || !offer.app || typeof offer.public !== 'boolean') return null;
  return offer as SourcePublishOffer;
}

export function createSourcePublishTools({
  current,
  nextId,
  listingStatus,
}: {
  /** The open app's key, or null. */
  current: () => string | null;
  /** Ids the offers are named by; per page or run, so an offer from elsewhere never matches. */
  nextId: () => string;
  /**
   * The status of the user's store listing for `app` (`get_review_feedback`'s read), or null when it
   * has none. `public: true` is offered only for an approved one. A failed read offers anyway:
   * civitai's own check on the press still refuses an app that is not live.
   */
  listingStatus: (app: string) => Promise<string | null>;
}): Record<string, AssistantTool> {
  const publish_app_source: AssistantTool = {
    description:
      'Offer to make the open app’s source code public on Civitai, or private again. Public means anyone who can see the app in the store can read its code as it is now on a read-only page on Civitai, which the store listing links as its Source; who can change it stays the same, and later changes are published only when the user publishes again. It changes nothing itself: the user sees a card that says so, with a button, and only their press does it. Civitai first checks its files for secrets and refuses if it finds any. Call it only after the user said yes to publishing (or unpublishing) the source.',
    activity: 'Preparing the offer…',
    inputSchema: {
      properties: {
        public: {
          type: 'boolean',
          description: 'true to make the source public, false to make it private again.',
        },
      },
      required: ['public'],
    },
    async execute(input) {
      const app = current();
      if (!app) throw new Error(NO_APP_FOR_SOURCE);
      if (typeof input.public !== 'boolean') throw new Error('public must be true or false.');
      if (input.public) {
        let status: string | null | undefined;
        try {
          status = await listingStatus(app);
        } catch {
          status = undefined;
        }
        if (status !== undefined && !sourcePublishAllowed(status))
          throw new Error(SOURCE_PUBLISH_AFTER_APPROVAL);
      }
      const offer: SourcePublishOffer = {
        awaitsUser: true,
        sourcePublish: nextId(),
        app,
        public: input.public,
        note: input.public
          ? 'The user now sees a card to make this app’s source public, with a button. Nothing changes until they press it; Civitai checks the files for secrets first and the card shows what it finds. Tell them that in one short sentence; your reply ends here.'
          : 'The user now sees a card to make this app’s source private again, with a button. Nothing changes until they press it. Tell them that in one short sentence; your reply ends here.',
      };
      return offer;
    },
  };
  return { [PUBLISH_APP_SOURCE]: publish_app_source };
}
